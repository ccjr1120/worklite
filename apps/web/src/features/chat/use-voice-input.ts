import { useEffect, useRef, useState } from 'react';
import { api } from '@/api/client';

const recordingLimitMs = 119_000;
type Status = 'idle' | 'requesting' | 'recording' | 'transcribing';

function microphoneError(cause: unknown): string {
  switch (cause instanceof DOMException ? cause.name : undefined) {
    case 'NotAllowedError': return '麦克风权限被拒绝，请在浏览器设置中允许访问后重试。';
    case 'NotFoundError': return '未找到麦克风，请连接设备后重试。';
    case 'NotReadableError': return '无法读取麦克风，请检查设备是否被其他应用占用。';
    default: return '无法录音，请检查麦克风后重试。';
  }
}

export function useVoiceInput(onText: (text: string) => void) {
  const [status, setStatus] = useState<Status>('idle');
  const [error, setError] = useState('');
  const [retryAudio, setRetryAudio] = useState<Blob | null>(null);
  const session = useRef<{ abort: AbortController; stop?: () => void } | null>(null);

  useEffect(() => () => {
    session.current?.abort.abort();
    session.current?.stop?.();
  }, []);

  async function transcribe(audio: Blob, signal: AbortSignal) {
    setStatus('transcribing');
    setError('');
    setRetryAudio(null);
    try {
      const { text } = await api.transcribe(audio, signal);
      if (signal.aborted) return;
      if (text.trim()) onText(text.trim());
      else setError('未识别到语音，请重新录制。');
    } catch (cause) {
      if (!signal.aborted) {
        setError(cause instanceof Error ? cause.message : '转写失败，请重试。');
        setRetryAudio(audio);
      }
    } finally {
      if (!signal.aborted) finish();
    }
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
    setRetryAudio(null);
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
      const timer = window.setTimeout(() => current.stop?.(), recordingLimitMs);
      let failed = false;
      current.stop = () => {
        window.clearTimeout(timer);
        if (recorder.state !== 'inactive') recorder.stop();
        release();
      };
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
        if (audio.size) void transcribe(audio, current.abort.signal);
        else {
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
    if (!retryAudio || session.current) return;
    const abort = new AbortController();
    session.current = { abort };
    void transcribe(retryAudio, abort.signal);
  }

  return { status, error, canRetry: Boolean(retryAudio), toggle, retry };
}
