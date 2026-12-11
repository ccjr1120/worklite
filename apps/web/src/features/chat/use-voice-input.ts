import { useEffect, useRef, useState } from 'react';
import { api } from '@/api/client';

const recordingLimitMs = 119_000;
type Status = 'idle' | 'requesting' | 'recording' | 'recorded' | 'transcribing' | 'sending';

function microphoneError(cause: unknown): string {
  switch (cause instanceof DOMException ? cause.name : undefined) {
    case 'NotAllowedError': return '麦克风权限被拒绝，请在浏览器设置中允许访问后重试。';
    case 'NotFoundError': return '未找到麦克风，请连接设备后重试。';
    case 'NotReadableError': return '无法读取麦克风，请检查设备是否被其他应用占用。';
    default: return '无法录音，请检查麦克风后重试。';
  }
}

type VoiceMessage = { clientMessageId: string; conversationId?: string };
type Pending = { audio: Blob; message: VoiceMessage; text?: string };

export function useVoiceInput(send: (text: string, message: VoiceMessage, signal: AbortSignal) => Promise<void>) {
  const [status, setStatus] = useState<Status>('idle');
  const [error, setError] = useState('');
  const [pending, setPending] = useState<Pending | null>(null);
  const session = useRef<{ abort: AbortController; stop?: () => void } | null>(null);

  useEffect(() => () => {
    session.current?.abort.abort();
    session.current?.stop?.();
  }, []);

  async function submit(item: Pending, signal: AbortSignal) {
    setError('');
    setPending(null);
    try {
      if (!item.text) {
        setStatus('transcribing');
        const { text } = await api.transcribe(item.audio, signal);
        if (signal.aborted) return;
        item.text = text.trim();
        if (!item.text) {
          setError('未识别到语音，请重新录制。');
          return;
        }
      }
      setStatus('sending');
      await send(item.text, item.message, signal);
    } catch (cause) {
      if (!signal.aborted) {
        setError(cause instanceof Error ? cause.message : '语音消息发送失败，请重试。');
        setPending(item);
      }
    } finally {
      if (!signal.aborted) finish();
    }
  }

  function cancel() {
    session.current?.abort.abort();
    session.current?.stop?.();
    setPending(null);
    finish();
  }

  function finish() {
    session.current = null;
    setStatus('idle');
  }

  async function toggle() {
    if (session.current) {
      session.current.stop?.();
      return;
    }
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

    const current: NonNullable<typeof session.current> = { abort: new AbortController() };
    session.current = current;
    setStatus('requesting');
    let stream: MediaStream | undefined;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const tracks = stream.getTracks();
      const release = () => tracks.forEach((track) => track.stop());
      if (current.abort.signal.aborted) {
        release();
        return;
      }
      const recorder = new MediaRecorder(stream);
      const chunks: Blob[] = [];
      let sendRequested = false;
      const timer = window.setTimeout(() => stopRecorder(), recordingLimitMs);
      let failed = false;
      const stopRecorder = () => {
        window.clearTimeout(timer);
        if (recorder.state !== 'inactive') recorder.stop();
        release();
      };
      current.stop = () => { sendRequested = true; stopRecorder(); };
      recorder.ondataavailable = (event) => {
        if (event.data.size) chunks.push(event.data);
      };
      recorder.onerror = () => {
        failed = true;
        current.stop?.();
        if (!current.abort.signal.aborted) {
          setError('录音中断，请重新录制。');
          finish();
        }
      };
      recorder.onstop = () => {
        window.clearTimeout(timer);
        current.stop = undefined;
        release();
        if (current.abort.signal.aborted || failed) return;
        const audio = new Blob(chunks, { type: recorder.mimeType });
        if (audio.size) {
          const item = { audio, message: { clientMessageId: crypto.randomUUID() } };
          if (!sendRequested) {
            session.current = null;
            setPending(item);
            setStatus('recorded');
          } else void submit(item, current.abort.signal);
        } else {
          setError('录音为空，请重新录制。');
          finish();
        }
      };
      recorder.start();
      setStatus('recording');
    } catch (cause) {
      current.stop?.();
      stream?.getTracks().forEach((track) => track.stop());
      if (!current.abort.signal.aborted) {
        setError(microphoneError(cause));
        finish();
      }
    }
  }

  function retry() {
    if (!pending || session.current) return;
    const abort = new AbortController();
    session.current = { abort };
    void submit(pending, abort.signal);
  }

  return { status, error, canRetry: Boolean(pending), toggle, cancel, retry };
}
