import { createFileRoute } from '@tanstack/react-router';
import diagram from '@/features/architecture/system.html?raw';

export const Route = createFileRoute('/architecture')({
  component: ArchitecturePage,
});

function ArchitecturePage() {
  return <iframe title="Chat 与 coder 实例钩子装配图" className="block h-dvh w-full border-0" sandbox="allow-scripts" srcDoc={diagram} />;
}
