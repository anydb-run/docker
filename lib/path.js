// Shared filesystem paths for AnyDB container scripts.

import { join, resolve } from 'node:path'

export const ROOT_DIR = resolve(import.meta.dirname, '..'),
  ENV_PATH = join(ROOT_DIR, '.env'),
  DATA_DIR = join(ROOT_DIR, 'data'),
  PANEL_DIR = join(ROOT_DIR, 'panel'),
  COMPOSE_BASE = join(ROOT_DIR, 'docker-compose.yml'),
  COMPOSE_PANEL = join(DATA_DIR, 'docker-compose.panel.yml')
