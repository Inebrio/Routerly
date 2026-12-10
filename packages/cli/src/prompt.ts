import chalk from 'chalk';

/**
 * The only entry point to Inquirer. When stdin closes before the answer (no TTY, `</dev/null`,
 * a pipe at EOF) Inquirer rejects with ExitPromptError while Node is already exiting with code 0:
 * report it on stderr and exit 1 instead of a stack trace or a misleading caller error.
 */
export async function ask(questions: unknown, options?: { output: NodeJS.WritableStream }) {
  const { default: inquirer } = await import('inquirer');
  try {
    return await (options ? inquirer.createPromptModule(options) : inquirer.prompt)(questions as never);
  } catch (err) {
    if ((err as Error | undefined)?.name !== 'ExitPromptError') throw err;
    console.error(chalk.red('Error: input closed before the prompt was answered (no interactive terminal). Pass the values as options instead; see --help.'));
    return process.exit(1);
  }
}
