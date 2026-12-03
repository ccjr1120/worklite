import { createFileRoute } from '@tanstack/react-router';
import diagram from '@/features/architecture/chat-agent.html?raw';

export const Route = createFileRoute('/architecture')({
  component: ArchitecturePage,
});

function ArchitecturePage() {
  return <iframe title="Chat Agent 实例架构图" className="block h-dvh w-full border-0" sandbox="allow-scripts" srcDoc={diagram} />;
}
