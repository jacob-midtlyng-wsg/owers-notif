import path from 'node:path'
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin'
import { defineConfig } from 'vitest/config'

export default defineConfig({
	plugins: [
		cloudflareTest(async () => ({
			wrangler: { configPath: './wrangler.jsonc' },
			// never touch real Cloudflare resources from tests
			remoteBindings: false,
			miniflare: {
				bindings: {
					// test-only: migrations applied in test/setup.ts
					TEST_MIGRATIONS: await readD1Migrations(path.join(import.meta.dirname, 'migrations')),
					ARCGIS_CLIENT_SECRET__EXAMPLE: 'test-secret',
				},
			},
		})),
	],
	test: { setupFiles: ['./test/setup.ts'] },
})
