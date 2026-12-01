import { run } from '../../../scripts/worklite-chat.mjs';
import { readableError } from '../../../scripts/cli/client.mjs';
import { terminalText } from '../../../scripts/cli/terminal.mjs';
import { createOpenTuiTerminal } from './terminal.mjs';

try {
  const options = JSON.parse(process.argv[2]);
  process.exitCode = await run(options, { terminalFactory: createOpenTuiTerminal });
} catch (error) {
  const failure = readableError(error);
  console.error(`Error: ${terminalText(failure.message)}`);
  process.exitCode = failure.exitCode;
}
