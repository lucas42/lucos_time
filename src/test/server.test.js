import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const PORT = 8765;

// Resolves to the status code, or rejects if the server has gone away
function get(path, method = 'GET') {
	return new Promise((resolve, reject) => {
		http.request({ host: '127.0.0.1', port: PORT, path, method, agent: false }, res => {
			res.resume();
			resolve(res.statusCode);
		}).on('error', reject).end();
	});
}

describe('server', () => {
	let server;

	before(async () => {
		server = spawn(process.execPath, ['server.js'], {
			cwd: fileURLToPath(new URL('..', import.meta.url)),
			// The upstream services point at a closed port: their refresh failures are logged and ignored
			env: {
				PORT: String(PORT),
				MEDIAURL: 'http://127.0.0.1:1',
				EOLAS_URL: 'http://127.0.0.1:1',
				KEY_LUCOS_EOLAS: 'test',
				LUCOS_CONTACTS_ORIGIN: 'http://127.0.0.1:1',
				KEY_LUCOS_CONTACTS: 'test',
			},
			stdio: ['ignore', 'pipe', 'ignore'],
		});
		await new Promise(resolve => server.stdout.once('data', resolve));
	});

	after(() => server.kill());

	it('refuses an unparseable path and carries on serving', async () => {
		assert.equal(await get('//'), 400);
		assert.equal(await get('/now'), 200);
	});

	it('has no route for triggering a cache refresh', async () => {
		assert.equal(await get('/refresh-eolas-cache', 'POST'), 404);
	});
});
