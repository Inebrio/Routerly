#!/usr/bin/env tsx
import { Command } from 'commander';
import chalk from 'chalk';
import { readFileSync } from 'node:fs';

const { version: pkgVersion } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf-8')) as { version: string };
import { makeAuthCommand } from './commands/auth.js';
import { makeModelCommand } from './commands/model.js';
import { makeRouterCommand } from './commands/router.js';
import { makeUserCommand } from './commands/user.js';
import { makeRoleCommand } from './commands/role.js';
import { makeReportCommand } from './commands/report.js';
import { makeServiceCommand } from './commands/service.js';
import { makeStatusCommand } from './commands/status.js';
import { makeUpdateCommand } from './commands/update.js';
import { makeTelemetryCommand } from './commands/telemetry.js';
import { makeNotificationCommand } from './commands/notification.js';
import { makeExportCommand, makeImportCommand } from './commands/config.js';
import { makeAuditCommand } from './commands/audit.js';
import { makeIntegrationsCommand } from './commands/integrations.js';
import { makeCatalogCommand } from './commands/catalog.js';
import { makeModulesCommand } from './commands/modules.js';
import { makeConnectionsCommand } from './commands/connections.js';
import { makeResilienceCommand } from './commands/resilience.js';
import { makeProfilesCommand } from './commands/profiles.js';
import { makeOptimizersCommand } from './commands/optimizers.js';
import { makeExperimentsCommand } from './commands/experiments.js';
import { makeSpendGroupsCommand } from './commands/spend-groups.js';
import { makeSpendLimitsCommand } from './commands/spend-limits.js';
import { makeClientsCommand } from './commands/clients.js';
import { makeMcpCommand } from './commands/mcp.js';
import { makeMcpServerCommand } from './commands/mcp-server.js';
import { makeMcpGatewayCommand } from './commands/mcp-gateway.js';
import { makeTokenCommand } from './commands/token.js';
import { makePermissionsCommand } from './commands/permissions.js';
import { makeSsoCommand } from './commands/sso.js';
import { CliConfigError } from './store.js';

const program = new Command();

program
  .name('routerly')
  .description(
    chalk.bold('Routerly.ai') + ' — One gateway. Any AI model. Total control.\n' +
    chalk.gray('Proxy, route and cost-track AI model calls from OpenAI/Anthropic-compatible clients.')
  )
  .version(pkgVersion);

program.addCommand(makeStatusCommand());
program.addCommand(makeAuthCommand());
program.addCommand(makeModelCommand());
program.addCommand(makeRouterCommand());
program.addCommand(makeUserCommand());
program.addCommand(makeRoleCommand());
program.addCommand(makeReportCommand());
program.addCommand(makeServiceCommand());
program.addCommand(makeUpdateCommand());
program.addCommand(makeTelemetryCommand());
program.addCommand(makeNotificationCommand());
program.addCommand(makeAuditCommand());
program.addCommand(makeIntegrationsCommand());
program.addCommand(makeCatalogCommand());
program.addCommand(makeModulesCommand());
program.addCommand(makeConnectionsCommand());
program.addCommand(makeSsoCommand());
program.addCommand(makeResilienceCommand());
program.addCommand(makeProfilesCommand());
program.addCommand(makeOptimizersCommand());
program.addCommand(makeExperimentsCommand());
program.addCommand(makeSpendGroupsCommand());
program.addCommand(makeSpendLimitsCommand());
program.addCommand(makeClientsCommand());
program.addCommand(makeMcpCommand());
program.addCommand(makeMcpServerCommand());
program.addCommand(makeMcpGatewayCommand());
program.addCommand(makeTokenCommand());
program.addCommand(makePermissionsCommand());
program.addCommand(makeExportCommand());
program.addCommand(makeImportCommand());

// `routerly ... | head -1`: the reader closing the pipe is not an error.
process.stdout.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') process.exit(0);
  throw err;
});

program.parseAsync(process.argv).catch((err: unknown) => {
  if (!(err instanceof CliConfigError)) throw err;
  console.error(chalk.red(err.message));
  process.exit(1);
});
