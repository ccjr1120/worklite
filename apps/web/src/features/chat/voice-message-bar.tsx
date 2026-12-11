import { useRef, useState } from 'react';
import { Pause, Play } from 'lucide-react';
import type { VoiceMetadata } from '@worklite/contracts';
import { VoiceWaveform } from './voice-recording-overlay';

export function VoiceMessageBar({ src, voice, text }: { src: string; voice: VoiceMetadata; text: string }) {
  const audio = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [error, setError] = useState(false);
  function failed() { setPlaying(false); setError(true); }

  return <div className="max-w-[85%] self-end rounded-lg bg-brand px-3 py-2 text-sm text-brand-foreground">
    {/* eslint-disable-next-line jsx-a11y/media-has-caption -- The accessible label supplies the full ASR transcript of this audio-only message. */}
    <audio ref={audio} src={src} preload="none" aria-label={text} onPlay={() => setPlaying(true)}
      onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)} onError={failed} />
    <button type="button" className="flex items-center gap-2" aria-label={playing ? '暂停语音' : '播放语音'}
      onClick={() => {
        const player = audio.current;
        if (!player) return;
        if (!player.paused) { player.pause(); return; }
        if (error) player.load();
        setError(false);
        void player.play().catch(failed);
      }}>
      {playing ? <Pause size={16} /> : <Play size={16} />}
      <VoiceWaveform levels={voice.peaks} />
      <span>{Math.ceil(voice.durationMs / 1000)}″</span>
    </button>
    {error && <span role="alert">语音播放失败</span>}
  </div>;
}
