import { useRef } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';

type Props = {
  images: readonly { url: string; name: string }[];
  index: number;
  open: boolean;
  trigger?: HTMLSpanElement;
  onNavigate: (url: string) => void;
  onClose: () => void;
};

export function ImageLightbox({ images, index, open, trigger, onNavigate, onClose }: Props) {
  const touch = useRef<{ id: number; x: number; y: number } | null>(null);
  const swiped = useRef(false);
  const image = images[index];
  if (!image) return null;

  function navigate(offset: number) {
    const next = images[index + offset];
    if (next) onNavigate(next.url);
  }

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => { if (!nextOpen) onClose(); }}>
      <DialogContent
        aria-describedby={undefined}
        className="w-fit max-w-[calc(100vw-32px)] touch-pan-y gap-0 p-12"
        finalFocus={() => trigger}
        onClickCapture={(event) => {
          if (swiped.current && event.detail > 0) {
            event.preventDefault();
            event.stopPropagation();
          }
        }}
        onClick={(event) => {
          if (event.target === event.currentTarget) onClose();
        }}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
          event.preventDefault();
          event.stopPropagation();
          navigate(event.key === 'ArrowLeft' ? -1 : 1);
        }}
        onPointerDown={(event) => {
          if (!event.isPrimary) return;
          swiped.current = false;
          touch.current = event.pointerType === 'touch' ? { id: event.pointerId, x: event.clientX, y: event.clientY } : null;
        }}
        onPointerUp={(event) => {
          const start = touch.current;
          if (start?.id !== event.pointerId) return;
          touch.current = null;
          const dx = event.clientX - start.x;
          const dy = event.clientY - start.y;
          if (Math.abs(dx) < 40 || Math.abs(dx) <= Math.abs(dy)) return;
          swiped.current = true;
          navigate(dx < 0 ? 1 : -1);
        }}
        onPointerCancel={(event) => {
          if (touch.current?.id === event.pointerId) touch.current = null;
        }}
      >
        <DialogTitle className="sr-only">{image.name}</DialogTitle>
        <img
          src={image.url}
          alt={image.name}
          decoding="async"
          draggable={false}
          className="block h-auto max-h-[calc(100dvh-128px)] max-w-full object-contain"
        />
        {images.length > 1 ? <>
          <Button type="button" variant="ghost" size="icon-compact" aria-label="上一张" aria-disabled={index === 0}
            className="absolute left-2 top-1/2 -translate-y-1/2 aria-disabled:opacity-50" onClick={() => navigate(-1)}>
            <ChevronLeft />
          </Button>
          <Button type="button" variant="ghost" size="icon-compact" aria-label="下一张" aria-disabled={index === images.length - 1}
            className="absolute right-2 top-1/2 -translate-y-1/2 aria-disabled:opacity-50" onClick={() => navigate(1)}>
            <ChevronRight />
          </Button>
        </> : null}
      </DialogContent>
    </Dialog>
  );
}
