export function VoiceWaveform({ levels }: { levels: number[] }) {
  return <span aria-hidden="true" className="flex h-8 items-center gap-0.5">
    {levels.map((level, i) => <span key={i} className="w-0.5 rounded-full bg-current" style={{ height: `${Math.max(8, level * 100 / 255)}%` }} />)}
  </span>;
}

export function VoiceRecordingOverlay({ durationMs, levels, cancelling }: { durationMs: number; levels: number[]; cancelling: boolean }) {
  const seconds = Math.floor(durationMs / 1000);
  return <div className="pointer-events-none fixed inset-0 z-50 grid place-items-center bg-black/25">
    <div className={`flex flex-col items-center gap-2 rounded-xl px-6 py-4 text-white ${cancelling ? 'bg-red-700' : 'bg-neutral-800'}`}>
      <span className="tabular-nums">{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}</span>
      <VoiceWaveform levels={levels} />
      <span role="status">{cancelling ? '松开手指，取消发送' : '松手发送，上滑取消'}</span>
    </div>
  </div>;
}
