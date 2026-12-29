 import { promises as fs } from 'fs';
 import querystring from 'querystring';
 import http from 'http';
 import { startCache as startEolasCache, refreshCache as refreshEolasCache, getCache as getEolasCache, getCacheStatus as getEolasCacheStatus } from './eolas-cache.js';
 import { startContactsCache, getContactsItems, getContactsCacheStatus } from './contacts-cache.js';
 import { getCurrentItems } from './temporal-matcher.js';

const port = process.env.PORT;
if (!port) throw "'PORT' environment variable not set";

// Media url is the url of a directory where the time videos are kept.  Each video is 10 minutes long and its file name is {MEDIAURL}/big_{hour}-{min}.mp4 (hour and min are two digit numbers and rounded to 10 minute intervals)
if (!process.env.MEDIAURL) throw "'MEDIAURL' environment variable not set";

http.ServerResponse.prototype.sendError = function sendError(code, message, headers) {
	if (!headers) headers = {};
	if (!('Content-Type' in headers)) headers['Content-Type'] = 'text/html';
	this.writeHead(code, headers);
	this.write('<br/><strong>Error:</strong> '+message);
	this.end();
};


http.ServerResponse.prototype.sendFile = async function sendFile(filename, mimetype, modifications) {
	const res = this;
	try {
		let data = await fs.readFile(filename);
		if (typeof modifications == 'function') data = modifications.call(data);
		res.writeHead(200, {'Content-Type': mimetype || 'text/html' });
		res.write(data);
		res.end();
	} catch {
		res.sendError(500, 'File "'+filename+'" can\'t be read from disk');
	}
};
http.createServer(async (req, res) => {
	var cookies = {};
	var agentid = null;
	if (req.headers.cookie) {
		cookies = querystring.parse(req.headers.cookie, '; ');
	}
	let url_parts;
	try {
		url_parts = new URL(req.url, 'http://localhost');
	} catch {
		res.sendError(400, 'Bad Request');
		return;
	}
	var path = url_parts.pathname;
	var params = url_parts.searchParams;
	switch (path) {
		case "/icon.png":
			res.sendFile("resources/icon.png", "image/png");
			break;
		case "/maskable_icon.png":
			res.sendFile("resources/maskable_icon.png", "image/png");
			break;
		case "/client.js":
			res.sendFile("resources/client.js", "text/javascript");
			break;
		case "/style.css":
			res.sendFile("resources/style.css", "text/css");
			break;
		case "/manifest.json":
			res.sendFile("resources/manifest.json", "application/manifest+json");
			break;
		case "/now":
			res.writeHead(200, {'Content-Type': "application/json", 'Access-Control-Allow-Origin': "*"});
			res.write(JSON.stringify(new Date().getTime()));
			res.end();
			break;
		case "/refresh-eolas-cache":
			if (req.method !== 'POST') {
				res.sendError(405, 'Method Not Allowed');
				break;
			}
			await refreshEolasCache();
			res.writeHead(200, {'Content-Type': 'application/json'});
			res.write(JSON.stringify({ ok: true, status: getEolasCacheStatus() }));
			res.end();
			break;
		case "/current-items": {
			try {
				const currentItemsResult = getCurrentItems(getEolasCache().items);
				currentItemsResult.items.push(...getContactsItems());
				res.writeHead(200, {'Content-Type': "application/json", 'Access-Control-Allow-Origin': "*"});
				res.write(JSON.stringify(currentItemsResult));
				res.end();
			} catch (e) {
				console.error('Error in /current-items handler:', e.message);
				res.sendError(500, 'Internal server error');
			}
			break;
		}
		case "/":
			res.sendFile("index.xhtml", "application/xhtml+xml", function () {
				return this.toString()
					.replace("$now$", new Date().toTimeString())
					.replace("$mediaurl$", process.env.MEDIAURL);
			});
			break;
		case "/_info": {
			const testurl = `${process.env.MEDIAURL}/big_00-00.mp4`;
			const eolasStatus = getEolasCacheStatus();
			const contactsStatus = getContactsCacheStatus();
			const output = {
				system: 'lucos_time',
				checks: {
					media: {
						techDetail: `Makes HEAD request for media file from url ${testurl}`,
						failThreshold: 5,
					},
					eolas: {
						techDetail: 'Checks whether the eolas RDF cache is populated and fresh',
						ok: eolasStatus.startingUp || (eolasStatus.populated && !eolasStatus.stale),
						debug: eolasStatus.stale
							? `Cache is stale: last refreshed ${eolasStatus.lastRefreshed}`
							: (eolasStatus.error || undefined),
						dependsOn: 'lucos_eolas',
					},
					contacts: {
						techDetail: 'Checks whether the contacts events cache is populated and fresh',
						ok: contactsStatus.startingUp || (contactsStatus.populated && !contactsStatus.stale),
						debug: contactsStatus.stale
							? `Cache is stale: last refreshed ${contactsStatus.lastRefreshed}`
							: (contactsStatus.error || undefined),
						dependsOn: 'lucos_contacts',
					},
				},
				metrics: {
					eolasLastRefreshed: {
						value: eolasStatus.lastRefreshed ? new Date(eolasStatus.lastRefreshed).getTime() : null,
						techDetail: 'Timestamp of the last eolas RDF cache refresh',
					},
					contactsLastRefreshed: {
						value: contactsStatus.lastRefreshed ? new Date(contactsStatus.lastRefreshed).getTime() : null,
						techDetail: 'Timestamp of the last contacts events cache refresh',
					},
				},
				ci: {
					circle: "gh/lucas42/lucos_time",
				},
				icon: "/icon.png",
				network_only: true,
				title: "Time",
				show_on_homepage: true,
			};
			try {
				const response = await fetch(testurl, { method: 'HEAD', signal: AbortSignal.timeout(900) });
				if (response.status !== 200) throw new Error(`Server returned HTTP Status Code ${response.status}`);
				output.checks.media.ok = true;
			} catch (error) {
				output.checks.media.ok = false;
				output.checks.media.debug = error.cause
					? `${error.message}: ${error.cause.code || error.cause.message}`
					: error.message;
			}
			res.writeHead(200, {'Content-Type': 'application/json' });
			res.write(JSON.stringify(output));
			res.end();
			break;
		}
		default:
			res.sendError(404, 'File Not Found');
	}
		
}).listen(port);
console.log('Server running at http://127.0.0.1:'+port+'/');

// Start eolas cache in the background (non-blocking)
startEolasCache().catch(err => { console.error(err.message); process.exit(1); });

// Start contacts cache in the background (non-blocking)
startContactsCache().catch(err => { console.error(err.message); process.exit(1); });
