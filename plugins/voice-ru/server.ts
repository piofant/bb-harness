import type { BbPluginApi } from "@get-bb/plugin-sdk";

/**
 * Голосовой ввод bb через локальный сервис распознавания (stt/server.py,
 * faster-whisper large-v3-turbo, язык жёстко русский). Сам плагин только
 * пересылает запись и отдаёт текст; модель, очередь и журнал — в сервисе.
 * Адрес сервиса — VOICE_RU_URL в окружении bb (по умолчанию 127.0.0.1:8791).
 */
const STT_URL = process.env.VOICE_RU_URL ?? "http://127.0.0.1:8791";

type TranscribeReply = { text?: string; error?: string; audio_s?: number; elapsed_s?: number };

export default async function plugin(bb: BbPluginApi) {
  bb.experimental_aiServices.register({
    id: "whisper-ru",
    displayName: "Whisper RU (локально)",
    transcribe: async (audio, { signal }) => {
      const started = Date.now();
      const body = new Uint8Array(await audio.arrayBuffer());
      let response: Response;
      try {
        response = await fetch(`${STT_URL}/transcribe`, {
          method: "POST",
          signal,
          headers: { "content-type": audio.type || "application/octet-stream" },
          body,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        bb.log.warn(`transcribe failed: bytes=${body.byteLength} ms=${Date.now() - started} error=${message}`);
        throw new Error(`Локальный сервис распознавания недоступен: ${message}`);
      }
      const reply = (await response.json().catch(() => ({}))) as TranscribeReply;
      if (!response.ok) {
        bb.log.warn(`transcribe failed: status=${response.status} bytes=${body.byteLength} ms=${Date.now() - started}`);
        throw new Error(reply.error ?? `Сервис распознавания ответил ${response.status}`);
      }
      bb.log.info(
        `transcribe ok: bytes=${body.byteLength} audio_s=${reply.audio_s} stt_s=${reply.elapsed_s} ms=${Date.now() - started} chars=${reply.text?.length ?? 0}`,
      );
      return reply.text ?? "";
    },
    status: async () => {
      try {
        const response = await fetch(`${STT_URL}/health`, { signal: AbortSignal.timeout(2000) });
        if (response.ok) return { ready: true };
        const reply = (await response.json().catch(() => ({}))) as { error?: string };
        return { ready: false, message: `Модель загружается или упала: ${reply.error ?? response.status}` };
      } catch {
        return { ready: false, message: `Сервис распознавания не отвечает на ${STT_URL}: запустите bb-voice-ru (см. README плагина)` };
      }
    },
  });

  bb.log.info(`loaded, stt=${STT_URL}`);
}
