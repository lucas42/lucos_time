import { Temporal } from '@js-temporal/polyfill';

// Fallback for calendars the polyfill can't evaluate (0.5.1 fails on Chinese months with Node 26's ICU).
// Native Temporal lacks the plain 'islamic' calendar, so it can't simply replace the polyfill.
const NativeTemporal = globalThis.Temporal;

const TIME_ZONE = 'Europe/London';

// Calendars whose temporal_id is populated in eolas are evaluated automatically.
// No hardcoded calendar-name → Temporal ID mapping needed here.

// Suppress repeated polyfill warnings: emit at most once per (calendar, UTC day).
// Resets automatically when the UTC date rolls over (checked against `now` on each call).
let _polyfillWarnedSet = new Set();
let _polyfillWarnDate = '';

// For each calendar in the cache with a temporal_id, we compute the current
// ZonedDateTime in that calendar system and match months by temporalMonthCode.
//
// Month matching: compare zdt.monthCode against month.temporalMonthCode.
// monthCode is stable across leap/non-leap years (unlike .month, which shifts
// in Hebrew leap years when Adar II is inserted before Nisan).
//
// Day-of-week matching: zdt.dayOfWeek is 1=Monday…7=Sunday (ISO 8601),
// which matches eolas's DayOfWeek.order field directly.

export function getCurrentItems(cacheItems, now) {
	if (!now) now = new Date();

	const instant = Temporal.Instant.fromEpochMilliseconds(now.getTime());
	// implByCalendar: calUri → the Temporal implementation that evaluated it (its values can't mix with the other's)
	const implByCalendar = new Map();
	// Base ZonedDateTime in London timezone with ISO calendar (used for dayOfWeek)
	const zdtLondon = instant.toZonedDateTimeISO(TIME_ZONE);

	const items = [];
	const seenUris = new Set();
	const currentFestivalUris = [];
	const clusterByFestivalUri = new Map();
	const intensityByFestivalUri = new Map();

	// cluster groups items that are really the same signal; by default an item is its own cluster.
	function addItem(item, cluster = item.uri, intensity = 1) {
		if (seenUris.has(item.uri)) return;
		seenUris.add(item.uri);
		items.push({ uri: item.uri, name: item.name, type: item.type, cluster, intensity });
	}

	// Match DayOfWeek — dayOfWeek is 1=Monday…7=Sunday in both Temporal and eolas
	for (const dow of cacheItems.daysOfWeek) {
		if (dow.order === zdtLondon.dayOfWeek) {
			addItem(dow);
		}
	}

	// Build a month lookup map for FestivalPeriod matching
	const monthByUri = new Map(cacheItems.months.map(m => [m.uri, m]));

	// For each calendar with a Temporal ID, compute the current date and match months/festivals
	const currentMonthUris = new Set();
	// monthDayMap: monthUri → day-of-month in that calendar (for fallback festival day matching)
	const monthDayMap = new Map();
	// zdtByCalendar: calUri → zdt (for FestivalPeriod date-range matching)
	const zdtByCalendar = new Map();
	const evaluatedCalendarNames = [];

	for (const [calUri, cal] of cacheItems.calendars) {
		if (!cal.temporalId) continue; // skip calendars without a Temporal ID

		// Eagerly probe monthCode and day so any polyfill bug throws here, not inside the inner loop.
		// If a calendar throws, log it and skip rather than crashing the whole request.
		let zdt, impl, error;
		for (const candidate of [Temporal, NativeTemporal]) {
			if (!candidate) continue;
			try {
				zdt = candidate.Instant.fromEpochMilliseconds(now.getTime()).toZonedDateTimeISO(TIME_ZONE).withCalendar(cal.temporalId);
				void zdt.monthCode;
				void zdt.day;
				impl = candidate;
				break;
			} catch (e) {
				error ??= e;
			}
		}
		if (!impl) {
			const todayUtc = now.toISOString().slice(0, 10);
			if (_polyfillWarnDate !== todayUtc) {
				_polyfillWarnDate = todayUtc;
				_polyfillWarnedSet = new Set();
			}
			if (!_polyfillWarnedSet.has(cal.temporalId)) {
				_polyfillWarnedSet.add(cal.temporalId);
				console.error(`Skipping calendar ${cal.name} (${cal.temporalId}):`, error.message);
			}
			continue;
		}
		implByCalendar.set(calUri, impl);
		evaluatedCalendarNames.push(cal.name);
		zdtByCalendar.set(calUri, zdt);

		for (const month of cacheItems.months) {
			if (month.calendarUri !== calUri) continue;
			if (!month.temporalMonthCode) continue;
			if (month.temporalMonthCode !== zdt.monthCode) continue;

			addItem(month);
			currentMonthUris.add(month.uri);
			monthDayMap.set(month.uri, zdt.day);
		}
	}

	// Check whether a single FestivalPeriod is current given the computed calendar states.
	// Duration semantics (from lucos_eolas):
	//   - startDay null:                    whole month matches
	//   - startDay set, durationDays null:  one day
	//   - startDay set, durationDays set:   durationDays consecutive days starting from startDay
	// Cross-month and cross-year boundaries are handled by Temporal.PlainDate.add({ days }).
	function isFestivalPeriodCurrent(period) {
		const { startMonthUri, startDay, durationDays } = period;
		if (!startMonthUri) return false;

		const month = monthByUri.get(startMonthUri);
		if (!month || !month.calendarUri || !month.temporalMonthCode) return false;

		const zdt = zdtByCalendar.get(month.calendarUri);
		if (!zdt) return false;
		const T = implByCalendar.get(month.calendarUri);

		// startDay null → match entire month
		if (startDay === null) {
			return zdt.monthCode === month.temporalMonthCode;
		}

		// startDay set → compute date range
		const today = zdt.toPlainDate();
		const calId = zdt.calendarId;

		// Try current year first, then year-1 to handle cross-year-boundary periods
		// (e.g. a period that started late last year and is still ongoing this year).
		for (const year of [today.year, today.year - 1]) {
			try {
				const startDate = T.PlainDate.from({
					calendar: calId,
					year,
					monthCode: month.temporalMonthCode,
					day: startDay,
				});
				// durationDays null or 1 → single day; otherwise span durationDays consecutive days
				const spanDays = (durationDays !== null && durationDays > 1) ? durationDays - 1 : 0;
				const endDate = spanDays > 0 ? startDate.add({ days: spanDays }) : startDate;

				if (T.PlainDate.compare(today, startDate) >= 0 &&
					T.PlainDate.compare(today, endDate) <= 0) {
					return true;
				}
			} catch {
				// Invalid date for this calendar (e.g. a start_day that doesn't exist in a leap year);
				// skip and try the next year.
			}
		}
		return false;
	}

	// Adds the ISO dates of a month/day span (in the calendar of `zdt`) for the year containing today to `dates`.
	// startDay null → whole month; otherwise durationDays (null = 1) days from startDay.
	// Returns true if the component could be evaluated.
	function addSpanDates(dates, month, startDay, durationDays) {
		const zdt = month && zdtByCalendar.get(month.calendarUri);
		if (!zdt || !month.temporalMonthCode) return false;
		try {
			const first = implByCalendar.get(month.calendarUri).PlainDate.from({ calendar: zdt.calendarId, year: zdt.year, monthCode: month.temporalMonthCode, day: startDay ?? 1 });
			const length = startDay === null ? first.daysInMonth : Math.max(durationDays ?? 1, 1);
			for (let i = 0; i < length; i++) {
				// Year-agnostic key in the component's own calendar, so a day reached via a year-crossing
				// period counts once. Components in different calendars are not unioned.
				const d = first.add({ days: i });
				dates.add(`${d.calendarId}:${d.monthCode}-${d.day}`);
			}
			return true;
		} catch {
			return false; // Month or day doesn't exist in this year (e.g. leap month)
		}
	}

	const seasonalFestivals = [];

	// Match Festivals — additive: current if day_of_month/month matches OR any FestivalPeriod matches.
	// day_of_month/month models the festival's defining day and is always checked.
	// FestivalPeriods model additional thematic windows and are checked independently.
	// Both paths are checked regardless of whether periods exist.
	for (const festival of cacheItems.festivals) {
		const dayMonthCurrent = !!(festival.monthUri &&
			currentMonthUris.has(festival.monthUri) &&
			(festival.dayOfMonth === null || festival.dayOfMonth === monthDayMap.get(festival.monthUri)));

		const currentPeriods = (cacheItems.festivalPeriods?.get(festival.uri) ?? []).filter(isFestivalPeriodCurrent);
		const hasCurrentPeriod = currentPeriods.length > 0;

		if (dayMonthCurrent || hasCurrentPeriod) {
			const cluster = festival.monthUri ?? festival.uri;
			// Highest intensity among current periods; the defining day alone is the full boost.
			const intensity = hasCurrentPeriod ? Math.max(...currentPeriods.map(p => p.intensity ?? 1.0)) : 1.0;
			addItem(festival, cluster, intensity);
			intensityByFestivalUri.set(festival.uri, intensity);
			clusterByFestivalUri.set(festival.uri, cluster);
			currentFestivalUris.push(festival.uri);
		}

		const seasonDates = new Set();
		let evaluable = false;
		if (festival.monthUri) {
			evaluable = addSpanDates(seasonDates, monthByUri.get(festival.monthUri), festival.dayOfMonth, 1) || evaluable;
		}
		for (const period of cacheItems.festivalPeriods?.get(festival.uri) ?? []) {
			if (!period.startMonthUri) continue;
			evaluable = addSpanDates(seasonDates, monthByUri.get(period.startMonthUri), period.startDay, period.durationDays) || evaluable;
		}
		if (evaluable) {
			seasonalFestivals.push({
				uri: festival.uri,
				name: festival.name,
				current: dayMonthCurrent || hasCurrentPeriod,
				seasonLengthDays: seasonDates.size,
			});
		}
	}

	// Match HistoricalEvents transitively via commemorates
	for (const festivalUri of currentFestivalUris) {
		const commemorated = cacheItems.commemoratesMap.get(festivalUri) || [];
		for (const eventUri of commemorated) {
			const event = cacheItems.historicalEvents.get(eventUri);
			if (event) {
				addItem(event, clusterByFestivalUri.get(festivalUri), intensityByFestivalUri.get(festivalUri));
			}
		}
	}

	return {
		items,
		seasonalFestivals,
		evaluated_calendars: evaluatedCalendarNames,
		timezone: TIME_ZONE,
		as_of: now.toISOString(),
	};
}
