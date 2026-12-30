import { generateTopicBlurb } from "./topic-blurb";
import { generateEditorNote } from "./editor-note";
import { resolveTopicSignalResult } from "./source-resolver";
import { getCachedBlurbs, getCitationHistory, setCachedBlurb } from "./blurb-cache";
import { issueIsReaderVisible } from "@/lib/issue-visibility";
import { normalizeUrl } from "./url-guard";
import { selectLetterSections } from "./select-sections";
import { buildDeterministicBlurb } from "./deterministic-fallback";
import { topicLabel, mapTopicsForUser, GENERIC_FALLBACK_TOPICS } from "@/lib/topics";
import { withDeadline } from "@/lib/with-deadline";
import type { BraveQuotaState } from "@/lib/brave";
import type { Issue, UserProfile, TopicId } from "@/lib/types";
import type { TopicBlurb } from "./types";
import { createSourceEvidence, type SourceObservation } from "./source-evidence";
type TopicFailureStage = "resolver" | "sourceUnavailable" | "sourceUnconfirmed" | "generation" | "other";
type TopicFailureCounts = Record<TopicFailureStage, number>;

function recordTopicFailure(counts: TopicFailureCounts | undefined, stage: TopicFailureStage): void {
  // Telemetry must never affect generation or rejection cleanup.
  try {
    if (counts) counts[stage] += 1;
  } catch {
    // Ignore telemetry failures.
  }
}

// Per-topic deadline covering the WHOLE search+generate path (both
// resolveTopicSignal attempts, including its own possible Gemini
// grounded-search fallback, plus generateTopicBlurb, including ITS possible
// Gemini text fallback). The model call is bounded per-attempt (60s) but the
// SDK retry + topic-blurb's parse-retry can stack a single blurb past 2
// minutes, and a Brave rate-limit can add a further ~20s Gemini round trip on
// top. This caps ONE topic so a pathologically slow one is recorded as failed
// and BACKFILLED from a fresher backup, rather than dominating the parallel
// wave and forcing the outer route/cron deadline to drop the WHOLE letter.
// The reject lands in selectLetterSections' per-topic .catch → null.
const TOPIC_GEN_DEADLINE_MS = 75_000;

/** The reader's own ranked pool (mains + their picked backups), plus a short
 *  ordered tail of GENERIC_FALLBACK_TOPICS not already in it. Pass 1 in
 *  selectLetterSections only reaches into the tail when the reader's own
 *  topics don't already fill the letter, so a normal day (the overwhelming
 *  common case) costs nothing extra — this only fires the day someone's
 *  actual picks all come up dry, so every reader still gets a full,
 *  freshly-generated letter instead of a stub, and the stand-in section reads
 *  as broadly relevant rather than a narrow topic nobody but them chose.
 *  Exported standalone (no Claude/Brave) so it's unit-testable in isolation. */
export function buildGenerationPool(readerPool: TopicId[]): TopicId[] {
  const extra = GENERIC_FALLBACK_TOPICS.filter((id) => !readerPool.includes(id));
  return [...readerPool, ...extra];
}

export async function generateIssue(
  user: UserProfile,
  weekOf: string,
  // How many sections the reader's letter holds (what they pay for). Their
  // `topics` is the ranked POOL — we fill the letter with the top topics that
  // have fresh info and use backups for any that are quiet. Defaults to the
  // whole pool (every caller that doesn't rank a deeper pool gets today's
  // behavior: every topic generated, in order).
  letterSize?: number,
  // Recency window for the live search. Defaults to past-week (the single
  // weekly letter). The multi-send cadence passes a "since the last letter"
  // date range so a topic with no NEW info reads as empty and gets backfilled
  // from a fresher one instead of repeating the same news across sends.
  freshness?: import("@/lib/brave").BraveSearchOptions["freshness"],
  // Topics that came back DRY this invocation, keyed (topic, period, window).
  // CALLER-OWNED, not module state: the cron creates ONE Set and passes it to
  // every subscriber's generateIssue call in its loop, so a dry topic re-spends
  // its 3 Brave queries (x2 with the wide retry) only ONCE per shared batch,
  // not once per subscriber — the multiplier that pushes daily-cadence search
  // volume past the free tier. Positive results don't need this (the blurb
  // cache already dedupes them); only dryness was uncached.
  //
  // Passing nothing (the onboarding /api/generate path, one subscriber per
  // call) defaults to a fresh Set scoped to just this call. A PRIOR module-
  // level Set here leaked a dry verdict from one subscriber's onboarding call
  // into a LATER, unrelated subscriber's onboarding call on the same warm
  // serverless instance — a stale/wrong "no news" skip with no connection to
  // that reader's actual search.
  dryCache: Set<string> = new Set<string>(),
  // In-flight de-dup, keyed the SAME as dryCache (topic|weekOf|freshness).
  // CALLER-OWNED, same sharing model as dryCache — the cron passes ONE Map to
  // every generateIssue call in a run (including the fast-fallback backup
  // layer's own call for the SAME subscriber). Closes a real gap found in
  // review (2026-07-29): withDeadline never cancels the underlying work, so a
  // timed-out live attempt keeps searching/generating in the background —
  // without this, the fast-fallback layer's smaller topic slice (a guaranteed
  // prefix-overlap with the orphaned attempt's first wave) would start a
  // FULL SECOND search+generation chain for topics already in flight, paying
  // twice on the exact rate-limited accounts the fallback exists to relieve.
  // A later subscriber reaching the same still-in-flight topic gets the same
  // benefit (closes the related dryCache-staleness gap: a topic slow enough
  // to miss its own deadline previously forced every later subscriber in the
  // batch to redo the identical slow search until it happened to finish).
  // Each caller still races its OWN TOPIC_GEN_DEADLINE_MS against the shared
  // promise (below) rather than inheriting whichever caller started it, so a
  // fresh caller isn't bound by a stale deadline that's already elapsed.
  // ONE divergence from dryCache's sharing model, despite the "same" framing
  // above: dryCache is append-only for the whole run, but an inFlight entry
  // is deliberately evicted once its outcome is anything other than a
  // genuine reusable result (a rejection, or a resolved null that ISN'T a
  // real dry verdict — see genLive's cleanup below) so a later caller gets
  // its own independent attempt instead of inheriting one bad draw for the
  // rest of the run.
  inFlight: Map<string, Promise<TopicBlurb | null>> = new Map(),
  // Topics that HARD-FAILED (exhausted every generation tier, or the search
  // itself threw) this run, keyed the SAME as dryCache. CALLER-OWNED, same
  // sharing model — the cron passes ONE Set to every generateIssue call in
  // its loop (alpha-spend-cap-02, found in review 2026-08-06 — see
  // alpha_full_app_review_2026-08-05.md). Deliberately SEPARATE from
  // dryCache rather than folded into it: dryCache means "genuinely no fresh
  // news," failedCache means "the pipeline itself broke" — conflating them
  // would make a provider outage silently read as a quiet news day in logs.
  // Without this, a topic that fails all five tiers for one subscriber gets
  // retried from scratch - full waterfall, every paid tier included - by
  // the cron's own Layer-1 fast-fallback retry and every later subscriber
  // who shares that topic,
  // inverting the cost-sharing property the whole cache system exists for
  // during exactly the highest-cost failure mode (a systemic outage or
  // truncation bug). Scoped to this run only (same lifetime as dryCache/
  // inFlight, freshly created per cron invocation) so a real transient blip
  // isn't blacklisted into tomorrow's run.
  failedCache: Set<string> = new Set<string>(),
  // Daily-send's shared paid-call budget. Topic and editor generation check it
  // immediately before every paid Anthropic or DeepSeek attempt, including
  // retries. Other callers omit it and retain their existing behavior.
  paidCallAllowed?: () => boolean | Promise<boolean>,
  // Shared by the caller's batch, including wider searches and fast fallback.
  // A standalone call starts fresh so a previous quota verdict cannot leak.
  quotaState: BraveQuotaState = { monthlyExhausted: false },
  topicFailureCounts?: TopicFailureCounts,
): Promise<Issue> {
  // Map the pickable "zodiac" topic to the reader's per-sign id, dropping it when
  // there's no birthday (see mapTopicsForUser). If the WHOLE pool maps to empty
  // (only reachable via a raw DB write — the product gates zodiac on a birthday,
  // and the cron skip-checks the effective pool), fail fast with a clear reason
  // instead of the generic "all sections failed" downstream.
  const pool = mapTopicsForUser(user.topics, user.birthday);
  if (pool.length === 0) {
    throw new Error("No usable topics after mapping (e.g. zodiac with no birthday)");
  }
  // NOTE: size is driven by the reader's OWN pool length (or their paid
  // letterSize), never the fallback-extended genPool below — the fallback
  // tail exists to fill slots the reader's own topics leave empty, not to
  // grow the letter itself.
  const size = Math.max(1, letterSize ?? pool.length);

  // The pool actually searched/generated against: the reader's pool plus a
  // generic fallback tail (see buildGenerationPool) so a dry day never leaves
  // a slot empty or falls back to a topic nobody but them picked.
  const genPool = buildGenerationPool(pool);

  // ONE round trip each for the whole pool's cache reads and its recently-
  // cited URLs, instead of one per topic inside genLive's per-wave calls below.
  // The cited-URL lookback (14 days) feeds the resolver's exclusion set: a
  // letter never re-covers an article this topic already cited — the fix for
  // a subscriber seeing the same articles across letters, and what makes the
  // wider-window retry below safe (older-but-uncovered is still new to HER).
  // Covers genPool (not just the reader's own topics) so a fallback topic's
  // cache/exclusion set is warm too, in case another subscriber already
  // triggered it today.
  const CITED_LOOKBACK_DAYS = 14;
  const sinceIso = new Date(
    Date.parse(`${weekOf}T12:00:00Z`) - CITED_LOOKBACK_DAYS * 86400000
  ).toISOString().slice(0, 10);
  const [cachedBlurbs, citationHistory] = await Promise.all([
    getCachedBlurbs(genPool as TopicId[], weekOf),
    getCitationHistory(genPool as TopicId[], sinceIso, weekOf),
  ]);
  // Normalize once to the url-guard identity the resolver compares against.
  const citedByTopic = new Map<string, Set<string>>();
  for (const [tid, urls] of citationHistory.urlsByTopic) {
    const set = new Set<string>();
    for (const u of urls) {
      const n = normalizeUrl(u);
      if (n) set.add(n);
    }
    if (set.size > 0) citedByTopic.set(tid, set);
  }
  const blockedByHistory = new Set<string>();
  const outputQualityMisses = new Set<string>();
  const sourceEvidence = createSourceEvidence<TopicBlurb>();

  // Generate a topic's section from FRESH live signal. Returns null WITHOUT a
  // model call when the topic has nothing new this period, so the selector can
  // skip it and reach for a backup. A cache hit = already generated this
  // period = include it. The per-(topic, week_of) cache is the cost unlock:
  // one generation per topic-week, shared across every subscriber to it.
  async function genLive(topicId: string): Promise<TopicBlurb | null> {
    const id = topicId as TopicId;
    const cached = cachedBlurbs.get(id) ?? null;
    // Treat a cached blurb with no items as a miss. A section whose links all
    // got guard-dropped when it was generated isn't worth a slot, so it must
    // never be served (to this reader or any later one) and the topic should
    // backfill instead.
    if (cached && cached.items.length > 0 && issueIsReaderVisible({ sections: [cached] })) {
      const value = { ...cached, topicLabel: topicLabel(id) };
      sourceEvidence.mark(value, "cached");
      return value;
    }
    if (citationHistory.state === "unavailable" || citationHistory.unavailableTopicIds.has(id)) {
      blockedByHistory.add(id);
      return null;
    }
    const dryKey = `${id}|${weekOf}|${freshness ?? "pw"}`;
    if (dryCache.has(dryKey)) return null; // searched dry earlier this batch — no re-search
    if (failedCache.has(dryKey)) throw new Error("Topic generation unavailable in this batch"); // no re-pay

    // Reuse an already-running search+generate for this exact key instead of
    // starting a duplicate one (see inFlight's own comment on generateIssue's
    // signature). The stored promise is the RAW underlying work, NOT
    // deadline-wrapped — each caller (the one that started it, or a later
    // reuser) races its OWN fresh TOPIC_GEN_DEADLINE_MS against this SAME
    // shared promise below, so a late reuser isn't bound by a deadline that's
    // already mostly elapsed for whoever started the work.
    let raw = inFlight.get(dryKey);
    const reused = raw !== undefined;
    if (!raw) {
      let failureStage: TopicFailureStage = "other";
      // The WHOLE search+generate path is under one deadline, not just the
      // model call. resolveTopicSignal can itself fall to Gemini's grounded
      // search when Brave is rate-limited (source-resolver.ts) — that
      // fallback has no deadline of its own, so without bounding it here a
      // slow/hung Gemini call could stack on top of a slow Claude call and
      // blow well past what TOPIC_GEN_DEADLINE_MS was meant to cap for this
      // topic's contribution to the parallel wave.
      raw = (async () => {
        const excludeUrls = citedByTopic.get(id);
        let selectedSource: Readonly<SourceObservation> | undefined;
        const onSourceObservation = (observation: Readonly<SourceObservation>) => {
          sourceEvidence.observe(observation);
          if (observation.outcome === "signal") selectedSource = observation;
        };
        failureStage = "resolver";
        let resolution = await resolveTopicSignalResult(id, weekOf, { liveOnly: true, freshness, excludeUrls, quotaState, onSourceObservation });
        // Dry in the tight since-last-send window? Retry ONCE at past-week before
        // giving up the slot. With the exclusion set filtering out everything
        // already cited, whatever the wide pass finds is guaranteed new to the
        // reader - this keeps daily letters grounded in real current articles.
        if (resolution.state !== "signal" && freshness && freshness !== "pw") {
          resolution = await resolveTopicSignalResult(id, weekOf, { liveOnly: true, freshness: "pw", excludeUrls, quotaState, onSourceObservation });
        }
        failureStage = "other";
        if (resolution.state !== "signal") {
          if (resolution.state !== "healthy-empty") {
            failureStage = resolution.state === "unavailable" ? "sourceUnavailable" : "sourceUnconfirmed";
            throw new Error("Topic sources unavailable or unconfirmed");
          }
          dryCache.add(dryKey);
          return null; // no fresh signal — skip, no model call
        }
        const signal = resolution.signal;
        let blurb: TopicBlurb;
        failureStage = "generation";
        try {
          blurb = await generateTopicBlurb(id, weekOf, signal, {
            paidCallAllowed,
          });
        } catch (generationError) {
          // Search already proved that this topic has real, citable material.
          // Preserve that material through a deterministic formatter when all
          // writer tiers are unavailable or the run is in a zero-cost mode.
          // Keep diagnostics free of reader topic text and provider errors.
          // If the signal cannot be parsed into safe source items, rethrow
          // so the existing backup and hard-failure paths still apply.
          const deterministic = buildDeterministicBlurb(signal);
          if (!deterministic) throw generationError;
          console.warn(
            "[assemble] model generation failed, using deterministic source fallback"
          );
          blurb = deterministic;
        }
        // Only cache a real section. If the guard dropped every link (0 items),
        // don't cache the empty result — otherwise every later subscriber to this
        // topic would read the empty blurb back as a "hit" and ship a link-less
        // section. Return null so the selector backfills this topic instead.
        // Deliberately NOT dryCache.add(dryKey) here — unlike the true
        // "!signal" dry case a few lines up, this is a MODEL OUTPUT quality
        // miss, not "no news this period." A fresh generation attempt (a
        // different model sample, non-deterministic) could easily survive the
        // guards next time, so this must NOT be remembered as a settled
        // verdict for the rest of the run the way genuine dryness is — the
        // cleanup below relies on this NOT being in dryCache to tell the two
        // resolved-null cases apart.
        if (blurb.items.length === 0) return null;
        // A section still carrying the resolver's source note would get the
        // whole letter hidden, and caching it would hand it to every reader
        // of this topic. Use the free deterministic version of the same
        // sources (it unwraps the note). Otherwise treat it like the empty
        // case above: null, uncached, so the selector backfills the slot.
        if (!issueIsReaderVisible({ sections: [blurb] })) {
          const clean = buildDeterministicBlurb(signal);
          if (!clean || clean.items.length === 0 || !issueIsReaderVisible({ sections: [clean] })) return null;
          console.warn("[assemble] generated section leaked the source note, using deterministic sources");
          blurb = clean;
        }
        // AWAITED, not fire-and-forget: this write feeds getCitationHistory's
        // cross-send repeat guard (a subscriber never seeing the same article
        // twice within 14 days). An unawaited write here can be silently
        // abandoned once the enclosing request finishes and the platform tears
        // the invocation down — verified live against production data: whole
        // days had ZERO topic_blurbs writes across every topic despite letters
        // generating and delivering fine that day, which is exactly what
        // dropped cache writes look like, and it broke the repeat guard for
        // real (a subscriber was shown the same 2-3 sources re-worded on
        // consecutive days because the exclusion set never saw what she was
        // actually sent). setCachedBlurb itself never throws — it catches its
        // own errors and warns — so this can't turn a real send into a
        // failure; it only makes sure the write gets a real chance to finish.
        failureStage = "other";
        await setCachedBlurb(blurb);
        if (selectedSource) sourceEvidence.mark(blurb, selectedSource);
        return blurb;
      })();
      // Evict this attempt from inFlight on any outcome that ISN'T a genuine,
      // reusable verdict — otherwise ONE subscriber's bad draw permanently
      // poisons this topic for EVERY later subscriber this run, worse than
      // the pre-fix behavior where each subscriber got its own independent
      // shot. Two such outcomes, found in review (2026-07-29, round 2 — the
      // first shipped without the second, a real gap):
      //   1. REJECTED — generateTopicBlurb's last-resort Sonnet call has no
      //      catch of its own (a truncation, a rate-limit, or a failed retry
      //      all propagate), so this can genuinely throw.
      //   2. RESOLVED to null via the guard-dropped-to-zero-items branch
      //      above — a model-output quality miss, NOT the true "!signal" dry
      //      case a few lines up. It resolves (doesn't throw), so a bare
      //      .catch() alone would never see it; checked here by testing
      //      dryCache, since only the genuine dry case adds to it.
      // A REAL result (a blurb, or a genuinely dry null) is deliberately left
      // cached: harmless either way, since it's already separately recorded
      // (setCachedBlurb / dryCache.add), both checked earlier in this
      // function before inFlight is ever consulted — so re-finding it here
      // for a rare very-late reuser costs nothing and changes nothing.
      raw.then(
        (result) => {
          if (result === null && !dryCache.has(dryKey) && inFlight.get(dryKey) === raw) {
            inFlight.delete(dryKey);
          }
        },
        () => {
          // A genuine hard failure (resolveTopicSignal threw, or
          // generateTopicBlurb exhausted every tier — see failedCache's own
          // comment on generateIssue's signature). Recorded BEFORE the
          // inFlight eviction below so a caller already waiting on this same
          // promise, or one that arrives between these two lines, can't slip
          // through and start its own duplicate full-waterfall retry.
          failedCache.add(dryKey);
          recordTopicFailure(topicFailureCounts, failureStage);
          if (inFlight.get(dryKey) === raw) inFlight.delete(dryKey);
        }
      );
      inFlight.set(dryKey, raw);
    }
    const value = await withDeadline(raw, TOPIC_GEN_DEADLINE_MS, "topic-blurb");
    // A resolved null without a confirmed dry verdict is an output-quality
    // miss. Keep its existing eviction/retry behavior, including shared work.
    if (value === null && !dryCache.has(dryKey)) outputQualityMisses.add(id);
    // This assembly cannot recover another caller's discovery provenance.
    if (value && reused) sourceEvidence.mark(value, "reused");
    return value;
  }

  // Pick the letter's sections from the ranked pool: top fresh topics first,
  // then fresh backups for quiet topics. Historical mock snapshots never enter
  // the production issue path. Each live generation is individually
  // error-trapped inside the selector, so one failed topic is backfilled rather
  // than sinking the whole letter.
  //
  // extractUrls (alpha-drift-r16-12): lets selectLetterSections reject a
  // candidate whose primary citation was already used by an earlier-chosen
  // section of THIS letter, so two sections never cite the same article --
  // see that function's own comment for why this is a selection-time check,
  // not a change to the shared per-topic-week generation/cache above.
  const extractBlurbUrls = (blurb: TopicBlurb): string[] => {
    const urls: string[] = [];
    for (const item of blurb.items) {
      if (item.primaryRef?.url) {
        const n = normalizeUrl(item.primaryRef.url);
        if (n) urls.push(n);
      }
      for (const ref of item.supplementaryRefs ?? []) {
        const n = normalizeUrl(ref.url);
        if (n) urls.push(n);
      }
    }
    return urls;
  };
  const selection = await selectLetterSections(genPool, size, genLive, null, extractBlurbUrls);
  const blurbs = selection.chosen.map((c) => c.value);
  if (blockedByHistory.size > 0) {
    console.warn(`[assemble] ${weekOf}: held ${blockedByHistory.size} topic(s) because citation history is unavailable`);
  }
  const quietTopics = selection.skippedDry.filter((id) => !blockedByHistory.has(id) && !outputQualityMisses.has(id));
  if (quietTopics.length > 0) {
    console.warn(
      `[assemble] ${weekOf}: skipped ${quietTopics.length} quiet topic(s)`
    );
  }
  if (selection.failedTopics.length > 0) {
    console.warn(`[assemble] ${weekOf}: ${selection.failedTopics.length} topic(s) failed or remained unconfirmed`);
  }
  if (outputQualityMisses.size > 0) {
    console.warn(`[assemble] ${weekOf}: ${outputQualityMisses.size} topic(s) had unusable generated output`);
  }
  // alpha-drift-r17-12 (found+fixed 2026-08-07): a topic dropped for citing
  // a URL an earlier section of this SAME letter already used has real,
  // fresh content -- it isn't "quiet" (skippedDry) and isn't a bundle-
  // upgrade under-fill either. Logged separately so an on-call engineer
  // reading this line isn't misdirected toward topic_quota/users.topics
  // when the actual cause is a same-day story overlap between two topics.
  if (selection.dedupedByUrl.length > 0) {
    console.warn(
      `[assemble] ${weekOf}: deduped ${selection.dedupedByUrl.length} topic(s) citing a URL already used elsewhere in this same letter`
    );
  }
  if (blurbs.length === 0) {
    if (blockedByHistory.size > 0) throw new Error("No usable sections while citation history is unavailable");
    throw new Error("All topic sections failed to generate");
  }
  // alpha-drift-r16-13 (found+fixed 2026-08-07): topic_quota is raised
  // independently of users.topics by customer.subscription.updated and
  // /api/stripe/update-quantity -- neither touches the topics array, and
  // nothing in the UI forces a reader to rank more topics right after
  // upgrading. If genPool (the reader's own picks + the generic-fallback
  // tail) ends up smaller than the new, larger `size`, the letter
  // structurally cannot fill every paid slot even on a day when every
  // candidate topic has fresh content -- not the "quiet day" case the
  // skippedDry warning above already covers. This was previously silent:
  // only the `=== 0` total-failure case above logged anything. A warning
  // here at least makes this class of under-delivery visible in logs
  // instead of persisting indefinitely until the reader happens to revisit
  // /topics -- matches the skippedDry warning's own severity (console.warn,
  // not an ops alert: this degrades a letter, it doesn't drop one). No
  // per-reader identifier in the message -- UserProfile carries no id, and
  // this codebase has no precedent of logging a subscriber's raw email;
  // the aggregate shortfall is still enough to spot the pattern in logs.
  if (blurbs.length < size) {
    // alpha-drift-r17-12: this used to hardcode "likely a recent bundle
    // upgrade" as the cause -- true when this warning was first written,
    // but the URL-collision dedup added the same round can independently
    // shrink blurbs.length below size on a day when topic_quota/users.topics
    // are perfectly fine. Name the actual observed cause(s) instead of
    // guessing one.
    const causes: string[] = [];
    if (outputQualityMisses.size > 0) {
      causes.push(`${outputQualityMisses.size} topic(s) had unusable generated output`);
    }
    if (selection.failedTopics.length > 0) {
      causes.push(`${selection.failedTopics.length} topic(s) failed or remained unconfirmed`);
    }
    if (blockedByHistory.size > 0) {
      causes.push(`${blockedByHistory.size} topic(s) held because citation history is unavailable`);
    }
    if (genPool.length < size) {
      causes.push(`genPool has only ${genPool.length} topics -- likely a recent bundle upgrade the reader hasn't re-ranked topics for yet`);
    }
    if (selection.dedupedByUrl.length > 0) {
      causes.push(`${selection.dedupedByUrl.length} topic(s) deduped for citing an already-used URL this letter (see the line above)`);
    }
    if (causes.length === 0) {
      causes.push("cause not identified from genPool size or URL dedup -- check skippedDry/generation failures above");
    }
    console.warn(
      `[assemble] ${weekOf}: letter under-filled -- ${blurbs.length}/${size} sections (${causes.join("; ")})`
    );
  }

  // Sections whose topicId isn't in the reader's OWN pool came from the
  // generic-fallback tail (buildGenerationPool) — a stand-in shown because
  // their real topics were quiet, not something they chose. The editor's note
  // needs this so it doesn't force a "this connects to your city/job" touch
  // onto a topic the reader never picked (see generateEditorNote's own
  // fallbackTopicIds param).
  const fallbackTopicIds = new Set(
    blurbs.filter((b) => !pool.includes(b.topicId as TopicId)).map((b) => b.topicId)
  );

  // Step 2 — personalized editor's note weaving the sections. If it fails,
  // fall back to a clean standalone intro rather than sinking the letter.
  //
  // KNOWN, NOT-YET-FIXED GAP (round 2 review, 2026-07-29): this call is NOT
  // deduped by inFlight — it's personalized per subscriber (can't be shared
  // the way a topic blurb is), so on a Layer-1 fast-fallback timeout, both the
  // orphaned live attempt (still running detached — withDeadline never
  // cancels it) and the fallback's own generateIssue() call each pay for
  // their own independent editor's-note Anthropic call. inFlight's dedup only
  // covers the search+topic-blurb portion of a timeout's cost, not this one.
  // Real fix needs cancellation threaded into the orphaned attempt (skip this
  // call once a fallback has taken over for that subscriber) — cross-cutting,
  // same complexity class as the AbortController work already deferred for
  // the search+blurb path; not rushing it in. Cost is bounded (usually one
  // extra Opus call, not a whole search+generation chain) and only recurs on
  // an actual timeout, not every send.
  //
  // alpha-drift-r21-05 (found+fixed 2026-08-14, self-audit): editor-note.ts's
  // findLexicalTells retry-once (added round 20) can add a SECOND Claude call
  // inside one invocation, which would have doubled the worst case above --
  // fixed there with a time-budget guard (skips the retry once ~60s of this
  // TOPIC_GEN_DEADLINE_MS-bounded 75s window have already elapsed, since a
  // call still running that long has almost certainly already been orphaned
  // by this withDeadline). The "one extra Opus call" bound above holds again
  // in the common case; a slow first call landing inside that 60s window that
  // ALSO trips the lexical-tell check is the one remaining edge where two
  // calls can still complete after this function has already given up.
  // alpha-drift-r15-07 (found+fixed 2026-08-06): this call ran the SAME
  // Claude -> Gemini -> Groq -> DeepSeek escalation shape as topic-blurb.ts,
  // but with no withDeadline of its own, unlike every genLive call above - its
  // own worst case is comparable to or worse than one topic
  // blurb (no cancellation on withDeadline means a caller giving up doesn't
  // stop the underlying call: an orphaned generateEditorNote kept running
  // and consuming real Anthropic/DeepSeek spend. Daily send passes one shared
  // paid-call guard through both topic and editor generation, so even an
  // orphaned invocation must reserve budget before starting another paid call. Reuses
  // TOPIC_GEN_DEADLINE_MS -- the existing catch below already has a clean
  // fallback intro, so a timeout here just takes that path instead of a
  // real failure, same as it always could.
  let editorIntro: string;
  try {
    editorIntro = await withDeadline(
      generateEditorNote(user, blurbs, fallbackTopicIds, {
        paidCallAllowed,
      }),
      TOPIC_GEN_DEADLINE_MS,
      "editor-note"
    );
  } catch {
    console.warn("[assemble] editor note failed, using fallback intro");
    const labels = blurbs.map((b) => b.topicLabel.toLowerCase());
    const list =
      labels.length > 1
        ? `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`
        : labels[0];
    editorIntro = `A few things worth your time today, across ${list}. Dig into whatever pulls at you and let the rest wait.`;
  }

  // Step 3 — assemble Issue
  const issue: Issue = {
    id: `${user.firstName.toLowerCase()}-${weekOf}`,
    volume: 1,
    number: 1,
    weekOf: formatWeekOf(weekOf),
    recipientFirstName: user.firstName,
    recipientCity: user.city,
    editorIntro,
    sections: blurbs.map((b) => ({
      topicId: b.topicId,
      topicLabel: b.topicLabel,
      intro: b.intro,
      items: b.items.map((it) => ({
        kind: it.kind,
        headline: it.headline,
        body: it.body,
        primaryRef: it.primaryRef,
        supplementaryRefs: it.supplementaryRefs,
        attribution: it.attribution,
      })),
    })),
  };

  // Logical resolver outcomes and final selected sections for this assembly.
  // These counts do not measure HTTP requests, persistence or email receipt.
  // Telemetry stays outside issue content and every shared/durable blurb cache.
  try { console.info("[source-evidence]", JSON.stringify(sourceEvidence.snapshot(blurbs))); }
  catch { /* diagnostics must not fail a usable issue */ }
  return issue;
}

export function formatWeekOf(iso: string): string {
  // 2026-05-17 → "Sunday, May 17, 2026"
  // Explicit Z anchor + timeZone:'UTC' -- alpha-drift-r14-04 (review
  // 2026-08-06): this was the one date helper in the codebase without a UTC
  // anchor, unlike lib/cadence.ts's own helpers and this exact file's
  // sibling shortWeek() in lib/email.ts. It only ever produced correct
  // output because every runtime that calls generateIssue() (GitHub
  // Actions' ubuntu-latest, Cloudflare Workers) happens to default to UTC --
  // an unenforced assumption, not a guarantee. Without the anchor, a
  // non-UTC TZ env (a CI image change, a misconfigured env var) would
  // silently shift this by a day for any generation happening near local
  // midnight in that runtime's timezone.
  const d = new Date(`${iso}T12:00:00Z`);
  return d.toLocaleDateString("en-US", {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  });
}
