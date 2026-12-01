import { run } from '../worklite-chat.mjs';
import { readableError } from './client.mjs';
import { terminalText } from './terminal.mjs';

try {
  process.exitCode = await run(JSON.parse(process.argv[2]));
} catch (error) {
  const failure = readableError(error);
  console.error(`Error: ${terminalText(failure.message)}`);
  process.exitCode = failure.exitCode;
}
