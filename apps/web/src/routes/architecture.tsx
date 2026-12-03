import { createFileRoute } from '@tanstack/react-router';
import { AgentArchitectureBoard } from '@/features/architecture/agent-architecture-board';

export const Route = createFileRoute('/architecture')({ component: AgentArchitectureBoard });
