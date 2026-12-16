import "server-only";
import { usageFromUnknown } from "@/lib/gateway/billing/billing";
import { costFilter } from "@/lib/gateway/billing/cost-cap";
import type { MeteredHit } from "@/lib/gateway/billing/meter";
import { estimateTokens } from "@/lib/gateway/billing/tokens";
import { asRecord } from "@/lib/gateway/core";
import { openUpstreamStream, withDeployment } from "@/lib/gateway/dispatch/chat";
import { prepareBody } from "@/lib/gateway/dispatch/upstream";
import { measureSpeech } from "@/lib/gateway/media/audio-usage";
import { mediaMeter } from "@/lib/gateway/media/media-meter";
import { keepServerFor, relaySse } from "@/lib/gateway/protocols/sse";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { cancelQuietly } from "@/lib/utils/streams";
import type { JsonMap, Principal } from "@/types/gateway";
import type { TokenUsage } from "@/types/billing";

export const SPEECH_PATH = "/audio/speech";
const AUDIO_DELTA = "speech.audio.delta";

type StreamEnd = (failure: unknown, cancelled: boolean) => Promise<void>;

export function wantsSpeechEvents(body: JsonMap): boolean {
  return body.stream_format === "sse";
}

export function relayBytes(source: ReadableStream<Uint8Array> | null, onEnd: StreamEnd): ReadableStream<Uint8Array> {
  const reader = source?.getReader() ?? null;
  let ended = false;
  let finished = () => {};
  keepServerFor(new Promise<void>((resolve) => (finished = resolve)));
  const end = async (failure: unknown, cancelled: boolean) => {
    if (ended) return;
    ended = true;
    try {
      await onEnd(failure, cancelled);
    } catch (err) {
      logger.error("gateway.stream_finish_failed", errorFields(err));
    } finally {
      finished();
    }
  };
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (!reader) {
          controller.close();
          await end(null, false);
          return;
        }
        let read: ReadableStreamReadResult<Uint8Array>;
        try {
          read = await reader.read();
        } catch (err) {
          controller.error(err);
          await end(err, false);
          return;
        }
        if (read.done) {
          controller.close();
          await end(null, false);
          return;
        }
        controller.enqueue(read.value);
      },
      cancel() {
        void cancelQuietly(reader);
        void end(null, true);
      },
    },
    { highWaterMark: 0 },
  );
}

export async function relaySpeech(input: {
  req: Request;
  principal: Principal;
  model: string;
  aliases: string[];
  body: JsonMap;
  clean: JsonMap;
}): Promise<Response> {
  const { req, principal, clean } = input;
  const events = wantsSpeechEvents(clean);
  const usage = mediaMeter(principal, input.model, input.body, "audio.speech");
  const routed = await withDeployment(
    input.aliases,
    principal.routeLimits,
    (dep, group) =>
      openUpstreamStream({
        dep,
        group,
        req,
        path: SPEECH_PATH,
        payload: prepareBody(dep, SPEECH_PATH, clean, group.strategy),
        ...(events ? {} : { accept: "*/*" }),
      }),
    { deferRelease: true, cost: costFilter(principal, clean), principal, signal: req.signal },
  ).catch(async (err) => {
    await usage.fail(err);
    throw err;
  });
  const { result, dep, group, release } = routed;
  const hit: MeteredHit = { dep, group, status: 200, json: null };
  let reported: JsonMap | null = null;
  let summary: JsonMap | null = null;
  const settle: StreamEnd = async (failure, cancelled) => {
    release();
    const hungUp = cancelled || Boolean(req.signal?.aborted);
    if (failure && !hungUp) {
      await usage.fail(failure, hit);
      return;
    }
    const measure = measureSpeech(clean, reported);
    const tokens: Partial<TokenUsage> = reported
      ? usageFromUnknown(reported)
      : { prompt_tokens: estimateTokens(typeof clean.input === "string" ? clean.input : "") };
    await (hungUp ? usage.cancelled(hit, measure, summary, tokens) : usage.ok(hit, measure, summary, tokens));
  };
  if (events) {
    return relaySse(result, {
      map: (json, type) => {
        const usageEvent = asRecord(json.usage);
        if (usageEvent) reported = usageEvent;
        if (type !== AUDIO_DELTA) summary = json;
        return json;
      },
      onEnd: settle,
    });
  }
  return new Response(relayBytes(result.body, settle), {
    status: result.status,
    headers: { "Content-Type": result.headers.get("content-type") ?? "application/octet-stream" },
  });
}
