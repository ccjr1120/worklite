import { useEffect, useRef, useState } from 'react';
import type { VoiceMetadata } from '@worklite/contracts';
import { api } from '@/api/client';

const recordingLimitMs = 119_000;
type Status = 'idle' | 'requesting' | 'recording' | 'recorded' | 'transcribing' | 'sending';
type Session = { abort: AbortController; release?: () => void; send?: () => void };
type Recording = {
  audio: Blob;
  clientMessageId: string;
  conversationId?: string;
  mobile: boolean;
  durationMs: number;
  peaks: number[];
  transcript?: { text: string; voice?: VoiceMetadata };
};

function microphoneError(cause: unknown): string {
  switch (cause instanceof DOMException ? cause.name : undefined) {
    case 'NotAllowedError': return '麦克风权限被拒绝，请在浏览器设置中允许访问后重试。';
    case 'NotFoundError': return '未找到麦克风，请连接设备后重试。';
    case 'NotReadableError': return '无法读取麦克风，请检查设备是否被其他应用占用。';
    default: return '无法录音，请检查麦克风后重试。';
  }
}

export function useVoiceInput(id: string | undefined, sent: (target: string) => Promise<void>) {
  const [status, setStatus] = useState<Status>('idle');
  const [error, setError] = useState('');
  const [pending, setPending] = useState<Recording | null>(null);
  const [meter, setMeter] = useState({ durationMs: 0, levels: [] as number[] });
  const session = useRef<Session | null>(null);

  useEffect(() => () => {
    session.current?.abort.abort();
    session.current?.release?.();
  }, []);

  function discard() {
    session.current?.abort.abort();
    session.current?.release?.();
    session.current = null;
    setPending(null);
    setStatus('idle');
  }

  async function submit(item: Recording, signal: AbortSignal) {
    setError('');
    setPending(null);
    try {
      if (!item.transcript) {
        setStatus('transcribing');
        let target;
        if (item.mobile) {
          item.conversationId ??= (await api.createConversation()).id;
          if (signal.aborted) return;
          target = { conversationId: item.conversationId, clientMessageId: item.clientMessageId };
        }
        const { text, audioId } = await api.transcribe(item.audio, signal, target);
        if (signal.aborted) return;
        if (!text.trim()) {
          setError('未识别到语音，请重新录制。');
          return;
        }
        if (item.mobile && audioId !== item.clientMessageId) throw new Error('录音保存失败，请重试。');
        item.transcript = { text: text.trim(), voice: audioId ? { audioId, durationMs: item.durationMs, peaks: item.peaks } : undefined };
      }
      setStatus('sending');
      item.conversationId ??= (await api.createConversation()).id;
      if (signal.aborted) return;
      await api.sendMessage(item.conversationId, { ...item.transcript, clientMessageId: item.clientMessageId, mentions: [] });
      if (!signal.aborted) await sent(item.conversationId);
    } catch (cause) {
      if (!signal.aborted) {
        setError(cause instanceof Error ? cause.message : '语音消息发送失败，请重试。');
        setPending(item);
      }
    } finally {
      if (!signal.aborted) {
        session.current = null;
        setStatus('idle');
      }
    }
  }

  async function start(mobile: boolean) {
    if (session.current) return;
    setError('');
    setPending(null);
    if (!window.isSecureContext) {
      setError('录音需要安全连接，请使用 HTTPS 或 localhost。');
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setError('当前浏览器不支持录音。');
      return;
    }

    const current: Session = { abort: new AbortController() };
    const { signal } = current.abort;
    session.current = current;
    setStatus('requesting');
    setMeter({ durationMs: 0, levels: [] });
    let stream: MediaStream | undefined;
    let context: AudioContext | undefined;
    let recorder: MediaRecorder | undefined;
    let frame = 0;
    let timer = 0;
    let limit = 0;
    function release() {
      cancelAnimationFrame(frame);
      window.clearTimeout(timer);
      window.clearTimeout(limit);
      if (recorder?.state === 'recording') recorder.stop();
      stream?.getTracks().forEach((track) => track.stop());
      if (context && context.state !== 'closed') void context.close().catch(() => {});
      context = undefined;
    }
    current.release = release;
    try {
      if (mobile) {
        context = new AudioContext();
        void context.resume().catch(() => {});
      }
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (signal.aborted) { release(); return; }
      recorder = new MediaRecorder(stream);
      const chunks: Blob[] = [];
      const analyser = context?.createAnalyser();
      if (context && analyser) context.createMediaStreamSource(stream).connect(analyser);
      const data = new Uint8Array(analyser?.fftSize ?? 0);
      const samples: { at: number; value: number }[] = [];
      let started = 0;
      let durationMs = 0;
      let frozen = false;
      let sendRequested = false;
      let item: Recording | undefined;
      const elapsed = () => Math.min(recordingLimitMs, Math.round(performance.now() - started));
      function sample() {
        if (!analyser) return;
        analyser.getByteTimeDomainData(data);
        let peak = 0;
        for (const value of data) peak = Math.max(peak, Math.abs(value - 128));
        const at = elapsed();
        samples.push({ at, value: Math.min(255, peak * 2) });
        setMeter({ durationMs: at, levels: samples.slice(-32).map((s) => s.value) });
        timer = window.setTimeout(() => { frame = requestAnimationFrame(sample); }, 50);
      }
      function freeze() {
        if (frozen) return;
        frozen = true;
        durationMs = elapsed();
        release();
        setMeter((previous) => ({ ...previous, durationMs }));
        setStatus('recorded');
      }
      current.send = () => {
        if (sendRequested) return;
        freeze();
        if (mobile && durationMs < 1000) {
          discard();
          setError('说话时间太短');
          return;
        }
        sendRequested = true;
        if (item) void submit(item, signal);
      };
      recorder.ondataavailable = (event) => { if (event.data.size) chunks.push(event.data); };
      recorder.onerror = () => {
        if (signal.aborted) return;
        discard();
        setError('录音中断，请重新录制。');
      };
      recorder.onstop = () => {
        if (signal.aborted) return;
        freeze();
        const audio = new Blob(chunks, { type: recorder!.mimeType });
        if (!audio.size) {
          discard();
          setError('录音为空，请重新录制。');
          return;
        }
        const peaks = Array<number>(32).fill(0);
        for (const { at, value } of samples) {
          const index = Math.min(31, Math.floor(at * 32 / Math.max(1, durationMs)));
          peaks[index] = Math.max(peaks[index]!, value);
        }
        item = { audio, conversationId: id, clientMessageId: crypto.randomUUID(), mobile, durationMs, peaks };
        if (sendRequested) void submit(item, signal);
      };
      recorder.start();
      started = performance.now();
      limit = window.setTimeout(freeze, recordingLimitMs);
      sample();
      setStatus('recording');
    } catch (cause) {
      if (signal.aborted) return;
      discard();
      setError(microphoneError(cause));
    }
  }

  function stopAndSend() {
    const current = session.current;
    if (current?.send) current.send();
    else if (current) discard();
  }

  function retry() {
    if (!pending || session.current) return;
    const abort = new AbortController();
    session.current = { abort };
    void submit(pending, abort.signal);
  }

  return { status, error, meter, canRetry: Boolean(pending), start, stopAndSend, discard, retry };
}
