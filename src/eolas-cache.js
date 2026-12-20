const EOLAS_URL = process.env.EOLAS_URL;
const KEY_LUCOS_EOLAS = process.env.KEY_LUCOS_EOLAS;
const REFRESH_INTERVAL_MS = 60 * 60 * 1000; // 1 hour
const RETRY_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes — used when cache is empty after a failed fetch
const STARTUP_GRACE_PERIOD_MS = 60 * 1000; // 1 minute
const STALE_THRESHOLD_MS = 3 * 60 * 60 * 1000; // 3 hours (3× refresh interval)

function buildCacheFromJson(daysOfWeekData, calendarsData, monthsData, festivalsData, historicalEventsData, festivalPeriodsData = []) {
	const daysOfWeek = daysOfWeekData.map(d => ({
		uri: d.uri,
		name: d.name,
		type: 'DayOfWeek',
		order: d.order,
	}));

	const calendars = new Map(calendarsData.map(c => [c.uri, {
		uri: c.uri,
		name: c.name,
		temporalId: c.temporal_id || null,
	}]));

	const months = monthsData.map(m => ({
		uri: m.uri,
		name: m.name,
		type: 'Month',
		orderInCalendar: m.order_in_calendar,
		calendarUri: m.calendar ? m.calendar.uri : null,
		temporalMonthCode: m.temporal_month_code || null,
	}));

	const festivals = festivalsData.map(f => ({
		uri: f.uri,
		name: f.name,
		type: 'Festival',
		monthUri: f.month ? f.month.uri : null,
		dayOfMonth: f.day_of_month !== null && f.day_of_month !== undefined ? f.day_of_month : null,
	}));

	const historicalEvents = new Map(historicalEventsData.map(e => [e.uri, {
		uri: e.uri,
		name: e.name,
		type: 'HistoricalEvent',
	}]));

	// Build commemoratesMap from festivals.
	// commemorates is a single FK (not M2M), so each entry is an array of 0 or 1 URIs.
	const commemoratesMap = new Map();
	for (const f of festivalsData) {
		if (f.commemorates) {
			commemoratesMap.set(f.uri, [f.commemorates.uri]);
		}
	}

	// Build festivalPeriods: Map<festivalUri, [{startMonthUri, startDay, durationDays, intensity}]>
	// Each festival can have zero or more temporal periods from lucos_eolas FestivalPeriod records.
	const festivalPeriods = new Map();
	for (const fp of festivalPeriodsData) {
		const festivalUri = fp.festival ? fp.festival.uri : null;
		if (!festivalUri) continue;
		if (!festivalPeriods.has(festivalUri)) festivalPeriods.set(festivalUri, []);
		festivalPeriods.get(festivalUri).push({
			startMonthUri: fp.start_month ? fp.start_month.uri : null,
			startDay: fp.start_day !== null && fp.start_day !== undefined ? fp.start_day : null,
			durationDays: fp.duration_days !== null && fp.duration_days !== undefined ? fp.duration_days : null,
			// Older eolas versions don't send intensity; 1.0 is the full boost.
			intensity: typeof fp.intensity === 'number' ? fp.intensity : 1.0,
		});
	}

	return { daysOfWeek, months, calendars, festivals, historicalEvents, commemoratesMap, festivalPeriods };
}

async function fetchTypeFromEolas(type, headers) {
	const url = `${EOLAS_URL}/metadata/${type}/list/`;
	const response = await fetch(url, { headers, signal: AbortSignal.timeout(30000) });
	if (!response.ok) {
		throw new Error(`Eolas returned HTTP ${response.status} for /${type}`);
	}
	return response.json();
}

async function fetchFromEolas() {
	const headers = {
		'User-Agent': process.env.SYSTEM || 'lucos_time',
		'Authorization': `Key ${KEY_LUCOS_EOLAS}`,
		'Accept': 'application/json',
	};

	const [daysOfWeekData, calendarsData, monthsData, festivalsData, historicalEventsData, festivalPeriodsData] = await Promise.all([
		fetchTypeFromEolas('dayofweek', headers),
		fetchTypeFromEolas('calendar', headers),
		fetchTypeFromEolas('month', headers),
		fetchTypeFromEolas('festival', headers),
		fetchTypeFromEolas('historicalevent', headers),
		fetchTypeFromEolas('festivalperiod', headers),
	]);

	return buildCacheFromJson(daysOfWeekData, calendarsData, monthsData, festivalsData, historicalEventsData, festivalPeriodsData);
}

let cache = {
	items: buildCacheFromJson([], [], [], [], []),
	lastRefreshed: null,
	error: null,
};

let startedAt = Date.now();

async function reportToScheduleTracker(success, message) {
	const endpoint = process.env.SCHEDULE_TRACKER_ENDPOINT;
	if (!endpoint) return;
	const payload = {
		system: process.env.SYSTEM || 'lucos_time',
		job_name: 'eolas-cache',
		frequency: REFRESH_INTERVAL_MS / 1000,
		status: success ? 'success' : 'error',
		...(message && { message }),
	};
	try {
		const response = await fetch(endpoint, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'User-Agent': process.env.SYSTEM || 'lucos_time',
			},
			body: JSON.stringify(payload),
			signal: AbortSignal.timeout(5000),
		});
		if (!response.ok) console.warn(`Schedule tracker returned HTTP ${response.status}`);
	} catch (err) {
		console.warn('Failed to update schedule tracker:', err.message);
	}
}

function verboseErrorMessage(error) {
	if (error.cause && error.cause.message) {
		return `${error.message}: ${error.cause.message}`;
	}
	return error.message;
}

export async function refreshCache() {
	try {
		const items = await fetchFromEolas();
		cache = {
			items,
			lastRefreshed: new Date(),
			error: null,
		};
		console.log('Eolas cache refreshed successfully');
		await reportToScheduleTracker(true);
	} catch (error) {
		const detail = verboseErrorMessage(error);
		cache.error = detail;
		console.error('Eolas cache refresh failed:', detail);
		await reportToScheduleTracker(false, detail);
	}
}

export function getCache() {
	return cache;
}

export function getCacheStatus() {
	const now = Date.now();
	const startingUp = !cache.lastRefreshed && (now - startedAt < STARTUP_GRACE_PERIOD_MS);
	const stale = cache.lastRefreshed !== null && (now - cache.lastRefreshed.getTime() > STALE_THRESHOLD_MS);
	return {
		populated: cache.lastRefreshed !== null,
		lastRefreshed: cache.lastRefreshed ? cache.lastRefreshed.toISOString() : null,
		error: cache.error,
		startingUp,
		stale,
	};
}

// For testing only — resets the startup timestamp
export function _resetStartedAt(timestamp = Date.now()) {
	startedAt = timestamp;
}

// For testing only — resets the cache to its initial (unpopulated) state
export function _resetCache() {
	cache = {
		items: buildCacheFromJson([], [], [], [], []),
		lastRefreshed: null,
		error: null,
	};
}

let refreshInterval = null;

// Returns the interval to use for the next scheduled refresh.
// Uses RETRY_INTERVAL_MS when the cache has never been successfully populated,
// so a startup failure self-heals within minutes rather than waiting a full hour.
export function _getNextRefreshIntervalMs() {
	return cache.lastRefreshed !== null ? REFRESH_INTERVAL_MS : RETRY_INTERVAL_MS;
}

function scheduleNextRefresh() {
	refreshInterval = setTimeout(async () => {
		await refreshCache();
		scheduleNextRefresh();
	}, _getNextRefreshIntervalMs());
}

export async function startCache() {
	if (!EOLAS_URL) throw new Error("'EOLAS_URL' environment variable not set");
	if (!KEY_LUCOS_EOLAS) throw new Error("'KEY_LUCOS_EOLAS' environment variable not set");
	await refreshCache();
	scheduleNextRefresh();
}

export function stopCache() {
	if (refreshInterval) {
		clearTimeout(refreshInterval);
		refreshInterval = null;
	}
}

// Exported for testing
export { buildCacheFromJson, verboseErrorMessage, STARTUP_GRACE_PERIOD_MS, STALE_THRESHOLD_MS, RETRY_INTERVAL_MS, REFRESH_INTERVAL_MS };
