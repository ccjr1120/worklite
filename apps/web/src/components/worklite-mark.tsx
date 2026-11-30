function WorkLiteMark({ className }: { className?: string }) {
  return <img src="/brand/worklite-desk.svg" className={`${className ?? 'size-5'} worklite-mark`} alt="" aria-hidden="true" draggable="false" />;
}

export { WorkLiteMark };
