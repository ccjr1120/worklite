import type { StatusProvider } from '../status-provider';
import { githubActionsProvider } from './github-actions';

/** Built-in providers shipped in the API bundle. Add new first-party providers here. */
export const BUILTIN_STATUS_PROVIDERS: readonly StatusProvider[] = [githubActionsProvider];
