/*
** Telemetry query preview module for Zabbix.
** Copyright (C) 2026 Telemetry query preview module contributors
**
** This program is free software: you can redistribute it and/or modify it under the terms of
** the GNU Affero General Public License as published by the Free Software Foundation, version 3.
**
** This program is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY;
** without even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.
** See the GNU Affero General Public License for more details.
**
** You should have received a copy of the GNU Affero General Public License along with this program.
** If not, see <https://www.gnu.org/licenses/>.
**
** SPDX-License-Identifier: AGPL-3.0-only
*/

/**
 * Adds a "Collection preview" row below the Granularity field of telemetry query item, item prototype and
 * discovery rule forms. The preview simulates the Zabbix server logic for the processing window
 * (src/libs/zbxtelemetry/telemetry_query.c, tq_get_timestamp_filter_bounds_unshifted()):
 *
 *   if (granularity > now - lasttimestamp)        window = [now - granularity, now)             (hopping)
 *   else start = max(lasttimestamp, now - lookback) window = [start, start + whole buckets)     (tumbling)
 *   collected range = window - time shift;  next lasttimestamp = window end (unshifted)
 *   buckets are aligned to the window start: intDiv(ts - lower, granularity) * granularity + lower
 */
class TelemetryQueryPreview {

	// The axis always shows at least this many runs.
	static RUNS_SHOWN = 4;
	// Runs simulated before the shown ones, so that the steady state is shown.
	static RUNS_WARMUP = 8;
	static MAX_BUCKETS_DRAWN = 120;
	// Narrowest run (px) that is drawn on its own; denser runs are drawn as one band.
	static MIN_RUN_PX = 12;
	// Narrowest bucket (px) that is drawn on its own; denser buckets are drawn as one striped bar.
	static MIN_BUCKET_PX = 3;
	// Minimum distance (px) between labelled ticks of the time axis.
	static MIN_TICK_PX = 64;
	static TICK_STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200,
		86400, 172800, 604800];
	// Width of the row labels (px), see .tqp-row-label in the stylesheet.
	static LABEL_WIDTH = 132;
	static INSTANCES = new WeakMap();

	static LIMITS = {
		time_shift: [0, 86400],
		lookback_limit: [1, 3 * 86400],
		granularity: [1, 86400]
	};

	/**
	 * Find telemetry query forms in the document (popups are added dynamically) and attach a preview to each.
	 */
	static scan(root = document) {
		for (const granularity_field of root.querySelectorAll('#js-item-granularity-field')) {
			const form = granularity_field.closest('form');

			if (form !== null && !TelemetryQueryPreview.INSTANCES.has(form)
					&& form.querySelector('[name="granularity"]') !== null
					&& form.querySelector('[name="lookback_limit"]') !== null
					&& form.querySelector('[name="time_shift"]') !== null) {
				TelemetryQueryPreview.INSTANCES.set(form, new TelemetryQueryPreview(form, granularity_field));
			}
		}
	}

	constructor(form, granularity_field) {
		this.form = form;
		this.granularity_field = granularity_field;

		this.label = document.createElement('label');
		this.label.className = 'tqp-label';
		this.label.textContent = 'Collection preview';

		this.field = document.createElement('div');
		this.field.className = 'form-field tqp-field';
		this.field.setAttribute('aria-live', 'polite');

		granularity_field.after(this.label, this.field);

		const update = () => this.schedule();

		form.addEventListener('input', update);
		form.addEventListener('change', update);
		form.addEventListener('click', e => {
			if (e.target.closest('#delay-flex-table') !== null) {
				update();
			}
		});

		// Item type changes show/hide the telemetry fields: follow the visibility of the Granularity field.
		new MutationObserver(update).observe(granularity_field, {attributes: true, attributeFilter: ['style', 'class']});
		new MutationObserver(update).observe(form, {childList: true, subtree: true});

		this.render();
	}

	schedule() {
		if (this.pending) {
			return;
		}

		this.pending = true;

		requestAnimationFrame(() => {
			this.pending = false;
			this.render();
		});
	}

	// --- Input --------------------------------------------------------------------------------------------------

	static parseTimeUnit(value) {
		value = String(value ?? '').trim();

		if (value === '') {
			return {error: 'empty'};
		}

		if (/[{}$]/.test(value)) {
			return {error: 'macro'};
		}

		const match = value.match(/^(\d+)([smhdw]?)$/);

		if (match === null || (match[1].length > 1 && match[1][0] === '0')) {
			return {error: 'invalid'};
		}

		const multipliers = {'': 1, s: 1, m: 60, h: 3600, d: 86400, w: 604800};

		return {seconds: parseInt(match[1], 10) * multipliers[match[2]]};
	}

	readInput() {
		const get = name => this.form.querySelector(`[name="${name}"]`)?.value ?? '';
		const fields = {
			delay: 'Update interval',
			time_shift: 'Time shift',
			lookback_limit: 'Lookback limit',
			granularity: 'Granularity'
		};
		const values = {};
		const errors = [];

		for (const [name, label] of Object.entries(fields)) {
			const parsed = TelemetryQueryPreview.parseTimeUnit(get(name));

			if (parsed.error === 'macro') {
				errors.push(`${label} uses a user macro; the preview needs plain time values.`);
			}
			else if (parsed.error !== undefined) {
				if (name !== 'delay') {
					errors.push(`${label}: enter a time value, e.g. 30s, 5m, 1h.`);
				}
				values[name] = null;
			}
			else {
				values[name] = parsed.seconds;

				const limits = TelemetryQueryPreview.LIMITS[name];

				if (limits !== undefined && (parsed.seconds < limits[0] || parsed.seconds > limits[1])) {
					errors.push(`${label} must be between ${TelemetryQueryPreview.formatDuration(limits[0])} and `
						+ `${TelemetryQueryPreview.formatDuration(limits[1])}.`);
				}
			}
		}

		// Custom intervals: flexible ones change the update interval, scheduling ones are not simulated.
		const flexible = [];
		let has_scheduling = false;

		for (const row of this.form.querySelectorAll('#delay-flex-table .form_row')) {
			const type = row.querySelector('[name$="[type]"]:checked')?.value;

			if (type === '0') {
				const parsed = TelemetryQueryPreview.parseTimeUnit(row.querySelector('[name$="[delay]"]')?.value);

				if (parsed.seconds > 0) {
					flexible.push(parsed.seconds);
				}
			}
			else if (type === '1' && (row.querySelector('[name$="[schedule]"]')?.value ?? '').trim() !== '') {
				has_scheduling = true;
			}
		}

		if (values.delay === 0 || values.delay === null) {
			if (flexible.length > 0) {
				values.delay = flexible[0];
				values.delay_note = 'The update interval is 0; the preview uses the first flexible interval.';
			}
			else if (errors.length === 0) {
				errors.push(has_scheduling
					? 'The item uses only scheduling intervals; the preview needs an update interval.'
					: 'Update interval: enter a time value, e.g. 1m, 15m, 1h.');
			}
		}
		else if (flexible.length > 0 || has_scheduling) {
			values.delay_note = 'Custom intervals are not simulated; the preview uses the update interval.';
		}

		return {values, errors};
	}

	// --- Simulation (same arithmetic as the Zabbix server) -------------------------------------------------------

	static bounds(lookback, granularity, now, lasttimestamp) {
		if (lasttimestamp > now) {
			lasttimestamp = now;
		}

		if (granularity > now - lasttimestamp) {
			return {lower: now - granularity, upper: now, hopping: true};
		}

		const start = Math.max(lasttimestamp, now - lookback);

		return {lower: start, upper: start + Math.floor((now - start) / granularity) * granularity, hopping: false};
	}

	/**
	 * Simulate the runs up to "now" and return the last "count" of them (oldest first).
	 */
	static simulate({delay, time_shift, lookback_limit, granularity}, now, count) {
		const runs = [];
		let lasttimestamp = 0;

		for (let i = count + TelemetryQueryPreview.RUNS_WARMUP - 1; i >= 0; i--) {
			const run = now - i * delay;
			const window = TelemetryQueryPreview.bounds(lookback_limit, granularity, run, lasttimestamp);

			runs.push({
				run,
				...window,
				from: Math.max(window.lower - time_shift, 0),
				to: Math.max(window.upper - time_shift, 0),
				buckets: Math.round((window.upper - window.lower) / granularity)
			});

			lasttimestamp = window.upper;
		}

		return {
			runs: runs.slice(-count),
			first: TelemetryQueryPreview.bounds(lookback_limit, granularity, now, 0)
		};
	}

	// --- Rendering ----------------------------------------------------------------------------------------------

	isVisible() {
		return this.granularity_field.isConnected && getComputedStyle(this.granularity_field).display !== 'none'
			&& !this.granularity_field.classList.contains('display-none');
	}

	render() {
		const visible = this.isVisible();

		this.label.style.display = visible ? '' : 'none';
		this.field.style.display = visible ? '' : 'none';

		if (!visible) {
			return;
		}

		const {values, errors} = this.readInput();
		const key = JSON.stringify([values, errors]);

		if (key === this.last_key) {
			return;
		}

		this.last_key = key;

		if (errors.length > 0) {
			this.field.replaceChildren(TelemetryQueryPreview.el('div', 'tqp-message', errors.join(' ')));

			return;
		}

		this.field.replaceChildren(this.build(values, this.trackWidth()));
		TelemetryQueryPreview.fitLabels(this.field);
		TelemetryQueryPreview.fitAxis(this.field);
	}

	/**
	 * Expected width of the bars (px); used to choose the time axis ticks and what can be drawn separately.
	 */
	trackWidth() {
		const width = Math.min(this.field.clientWidth || 760, 760);

		return Math.max(width, 420) - TelemetryQueryPreview.LABEL_WIDTH;
	}

	/**
	 * Hide texts that do not fit into their bar (the full text stays in the tooltip). Narrow bars that are worth
	 * reading (time shift, lookback limit, the current run's buckets) get their text next to the bar instead,
	 * when the track is free on the left.
	 */
	static fitLabels(root) {
		for (const segment of root.querySelectorAll('.tqp-seg')) {
			const texts = [...segment.querySelectorAll('.tqp-seg-main, .tqp-seg-time')];

			if (texts.length === 0 || segment.scrollWidth <= segment.clientWidth + 1) {
				continue;
			}

			if (segment.dataset.outside !== undefined && TelemetryQueryPreview.labelOutside(segment, texts)) {
				texts.forEach(text => text.remove());
				continue;
			}

			// Drop the clock time first, then the duration.
			for (const text of texts.reverse()) {
				if (segment.scrollWidth > segment.clientWidth + 1) {
					text.remove();
				}
			}
		}
	}

	static labelOutside(segment, texts) {
		const track = segment.parentElement;
		const label = TelemetryQueryPreview.el('div', 'tqp-out', texts.map(text => text.cloneNode(true)), {
			style: `right: calc(${100 - parseFloat(segment.style.left)}% + 4px)`
		});

		track.append(label);

		const rect = label.getBoundingClientRect();
		const blocked = rect.left < track.getBoundingClientRect().left + 2
			|| [...track.querySelectorAll('.tqp-seg')].some(other => {
				if (other === segment || other.classList.contains('tqp-shift-ghost')) {
					return false;
				}

				const other_rect = other.getBoundingClientRect();

				return other_rect.right > rect.left - 2 && other_rect.left < rect.right + 2;
			});

		if (blocked) {
			label.remove();
		}

		return !blocked;
	}

	/**
	 * Hide time axis labels that would overlap the "now" label, each other or the left edge.
	 */
	static fitAxis(root) {
		for (const axis of root.querySelectorAll('.tqp-axis')) {
			const left = axis.getBoundingClientRect().left;
			let limit = axis.querySelector('.tqp-axis-now').getBoundingClientRect().left - 8;

			for (const label of [...axis.querySelectorAll('.tqp-tick-label')].reverse()) {
				const rect = label.getBoundingClientRect();

				if (rect.right > limit || rect.left < left) {
					label.remove();
				}
				else {
					limit = rect.left - 8;
				}
			}
		}
	}

	build(values, width) {
		const el = TelemetryQueryPreview.el;
		const fd = TelemetryQueryPreview.formatDuration;
		const {delay, time_shift, lookback_limit, granularity} = values;

		// Example "now": the next run aligned to the update interval.
		const now = Math.ceil(Date.now() / 1000 / delay) * delay;

		// Linear time axis, so that every bar is as long as the time it stands for. It covers the last runs and
		// the furthest a run reaches back (time shift + lookback limit, or time shift + granularity when hopping).
		const axis = TelemetryQueryPreview.makeAxis(now,
			Math.max(TelemetryQueryPreview.RUNS_SHOWN * delay, time_shift + Math.max(lookback_limit, granularity)),
			width
		);

		// Runs too dense to draw one by one are drawn as a band.
		const dense = delay / axis.span * width < TelemetryQueryPreview.MIN_RUN_PX;
		const {runs, first} = TelemetryQueryPreview.simulate(values, now, dense
			? TelemetryQueryPreview.RUNS_SHOWN
			: Math.max(Math.ceil(axis.span / delay), TelemetryQueryPreview.RUNS_SHOWN)
		);
		const current = runs[runs.length - 1];
		const previous = runs[runs.length - 2];
		const fmt = TelemetryQueryPreview.timeFormatter(now, [delay, time_shift, lookback_limit, granularity]);
		const range = (from, to) => {
			const day = t => new Date(t * 1000).toDateString();

			// Show the date on both ends when the range crosses midnight.
			return day(from) !== day(to) && day(from) !== day(now)
				? `${fmt(from)} – ${fmt(to, true)}`
				: `${fmt(from)} – ${fmt(to)}`;
		};

		const root = el('div', 'tqp');

		// 1. Update interval: the runs on the axis.
		const runs_track = this.track(axis);

		if (dense) {
			const count = Math.round((now - delay - axis.from) / delay);

			const band = this.segment(runs_track, axis, axis.from, now - delay, 'tqp-run tqp-run-many',
				[`every ${fd(delay)}`, `${count} runs`],
				`${count} earlier runs, every ${fd(delay)}`
			);

			// One line per run, to scale.
			TelemetryQueryPreview.pattern(band, delay, now - delay - axis.from, width * (now - delay - axis.from) / axis.span,
				'linear-gradient(90deg, var(--tqp-run-border) 0 1px, transparent 1px)'
			);
		}

		for (const run of dense ? [current] : runs) {
			const is_current = run === current;

			this.segment(runs_track, axis, run.run - delay, run.run, is_current ? 'tqp-run tqp-current' : 'tqp-run',
				[fd(delay), `run ${fmt(run.run)}`],
				`${is_current ? 'Current run' : 'Run'} at ${fmt(run.run)} (update interval ${fd(delay)})`
			);
		}

		root.append(this.row('Update interval', fd(delay), runs_track));

		// 2. Time shift.
		const shift_track = this.track(axis, true);

		if (time_shift > 0) {
			this.segment(shift_track, axis, now - time_shift, now, 'tqp-shift', [fd(time_shift), range(now - time_shift, now)],
				`Time shift ${fd(time_shift)}: the newest ${fd(time_shift)} (${range(now - time_shift, now)}) is not collected yet`,
				true
			);
		}
		else {
			shift_track.append(el('span', 'tqp-track-note', 'no time shift'));
		}

		root.append(this.row('Time shift', fd(time_shift), shift_track));

		// 3. Lookback limit (the maximum reach of one run).
		const lookback_track = this.track(axis, true);

		this.segment(lookback_track, axis, now - time_shift - lookback_limit, now - time_shift, 'tqp-lookback',
			[fd(lookback_limit), range(now - time_shift - lookback_limit, now - time_shift)],
			`Lookback limit ${fd(lookback_limit)}: a run never reads data older than `
				+ `${range(now - time_shift - lookback_limit, now - time_shift)}`,
			true
		);
		this.placeholder(lookback_track, axis, now, time_shift);
		root.append(this.row('Lookback limit', fd(lookback_limit), lookback_track));

		// 4. Granularity: buckets collected by the runs on the axis (current run highlighted).
		const bucket_track = this.track(axis, true);
		const bucket_px = granularity / axis.span * width;
		const overlap = current.lower < previous.upper;
		let drawn = runs.filter(run => run.to > run.from && run.to > axis.from);

		if (overlap) {
			// Overlapping windows: older runs would only be drawn under the newer ones.
			drawn = drawn.slice(-TelemetryQueryPreview.RUNS_SHOWN);
		}
		else if (dense) {
			// Earlier runs as one bar: in the steady state they all collect the same amount.
			drawn = [current];

			if (previous.to > previous.from && previous.to > axis.from) {
				const gap = current.lower - previous.upper;
				const band_span = previous.to - axis.from;
				const band = this.segment(bucket_track, axis, axis.from, previous.to,
					`tqp-bucket tqp-bucket-many${gap > 0 ? ' tqp-bucket-gaps' : ''}`,
					[`${previous.buckets} × ${fd(granularity)} per run`, gap > 0 ? `${fd(gap)} gap after each` : 'earlier runs'],
					`Earlier runs (every ${fd(delay)}) collect ${previous.buckets} × ${fd(granularity)} each`
						+ (gap > 0 ? `, followed by a ${fd(gap)} gap that is not collected` : '')
				);
				const band_px = width * band_span / axis.span;

				// To scale: the collected part and the gap of every run, or the bucket borders.
				if (gap > 0) {
					const collected = (delay - gap) / delay * 100;

					TelemetryQueryPreview.pattern(band, delay, band_span, band_px, `linear-gradient(90deg, transparent 0 `
						+ `${100 - collected}%, var(--tqp-bucket-old-bg) ${100 - collected}%)`
					);
				}
				else {
					TelemetryQueryPreview.pattern(band, granularity, band_span, band_px,
						'linear-gradient(90deg, var(--tqp-bucket-border) 0 1px, transparent 1px)'
					);
				}
			}
		}

		for (const run of drawn) {
			const is_current = run === current;

			// Texts of older overlapping windows would be cut off by the newer ones.
			const labelled = is_current || !overlap;

			if (run.buckets <= TelemetryQueryPreview.MAX_BUCKETS_DRAWN && bucket_px >= TelemetryQueryPreview.MIN_BUCKET_PX) {
				for (let b = 0; b < run.buckets; b++) {
					const from = run.from + b * granularity;

					this.segment(bucket_track, axis, from, from + granularity,
						`tqp-bucket${is_current ? ' tqp-current' : ''}`,
						run.buckets === 1 && labelled ? [fd(granularity), range(from, from + granularity)] : [],
						`Bucket ${range(from, from + granularity)}${is_current ? ' (current run)' : ` (run at ${fmt(run.run)})`}`,
						is_current
					);
				}
			}
			else {
				this.segment(bucket_track, axis, run.from, run.to, `tqp-bucket tqp-bucket-many${is_current ? ' tqp-current' : ''}`,
					labelled ? [`${run.buckets} × ${fd(granularity)}`, range(run.from, run.to)] : [],
					`${run.buckets} buckets of ${fd(granularity)}: ${range(run.from, run.to)}`
						+ (is_current ? ' (current run)' : ` (run at ${fmt(run.run)})`),
					is_current
				);
			}
		}

		// Gaps between the ranges of consecutive runs (also the one that starts before the axis).
		const gap_runs = dense ? [previous, current] : runs;

		for (let i = 1; i < gap_runs.length; i++) {
			const gap_from = gap_runs[i - 1].to;
			const gap_to = gap_runs[i].from;

			if (gap_to > gap_from && gap_runs[i].to > gap_runs[i].from) {
				this.segment(bucket_track, axis, gap_from, gap_to, 'tqp-gap', [`${fd(gap_to - gap_from)} gap`],
					`Not collected: ${range(gap_from, gap_to)}`
				);
			}
		}

		this.placeholder(bucket_track, axis, now, time_shift);
		root.append(this.row('Granularity', fd(granularity), bucket_track));

		// Time axis under the bars.
		root.append(this.axisRow(axis, now, fmt));

		// Summary.
		root.append(this.summary(values, runs, first, now, fmt, range));

		return root;
	}

	summary({delay, time_shift, lookback_limit, granularity, delay_note}, runs, first, now, fmt, range) {
		const el = TelemetryQueryPreview.el;
		const fd = TelemetryQueryPreview.formatDuration;
		const current = runs[runs.length - 1];
		const previous = runs[runs.length - 2];
		const lines = [];

		const add = (text, type = 'info') => lines.push(el('li', `tqp-${type}`, text));

		if (current.to <= current.from) {
			add(`No data is collected: the lookback limit (${fd(lookback_limit)}) is shorter than the granularity `
				+ `(${fd(granularity)}), so a run never contains a whole bucket.`, 'warning');
		}
		else {
			add(el('span', null, [
				'Run at ', el('strong', null, fmt(current.run)), ' collects ',
				el('strong', null, range(current.from, current.to)), ` · ${current.buckets} × ${fd(granularity)} `
					+ `bucket${current.buckets === 1 ? '' : 's'}`
					+ (time_shift > 0 ? ` · ${fd(time_shift)} behind the run time` : '')
			]));

			const gap = current.lower - previous.upper;

			if (gap > 0) {
				add(`${fd(gap)} gap between the ranges of consecutive runs: data in the gaps is never collected `
					+ `(lookback limit ${fd(lookback_limit)} < update interval ${fd(delay)}).`, 'warning');
			}
			else if (gap < 0) {
				add(`${fd(-gap)} overlap between consecutive runs: the same data is aggregated again on every run `
					+ `(granularity ${fd(granularity)} > update interval ${fd(delay)}).`, 'warning');
			}
			else if (delay % granularity !== 0 && !current.hopping) {
				add(`Continuous, no gaps or overlap. The update interval is not a multiple of the granularity, so runs `
					+ `collect a varying number of buckets; the remainder is collected by the next run.`);
			}
			else {
				add('Continuous: consecutive runs collect adjacent ranges, no gaps and no overlap.', 'ok');
			}
		}

		if (first.upper > first.lower) {
			add(`First run after the item is created or changed collects up to the lookback limit: `
				+ `${range(Math.max(first.lower - time_shift, 0), Math.max(first.upper - time_shift, 0))}.`);
		}

		if (lookback_limit > delay && granularity <= delay) {
			add(`After an interruption, the next run catches up at most ${fd(lookback_limit)} of missed data; `
				+ `anything older is skipped.`);
		}

		if (delay_note !== undefined) {
			add(delay_note);
		}

		add('Times are an example based on the next run aligned to the update interval; the server decides the '
			+ 'actual schedule.', 'muted');

		return el('ul', 'tqp-summary', lines);
	}

	// --- Drawing helpers ----------------------------------------------------------------------------------------

	row(label, value, track) {
		const el = TelemetryQueryPreview.el;

		return el('div', 'tqp-row', [
			el('span', 'tqp-row-label', [label, el('span', 'tqp-row-value', value)]),
			track
		]);
	}

	/**
	 * A bar track with a grid line at every tick of the time axis.
	 */
	track(axis, hatched = false) {
		const el = TelemetryQueryPreview.el;
		const track = el('div', `tqp-track${hatched ? ' tqp-hatched' : ''}`);

		for (const tick of axis.ticks) {
			track.append(el('span', `tqp-grid${TelemetryQueryPreview.isMidnight(tick) ? ' tqp-grid-day' : ''}`, null,
				{style: `left: ${axis.x(tick)}%`}
			));
		}

		return track;
	}

	/**
	 * Draw the part of [from, to) that is on the axis.
	 */
	segment(track, axis, from, to, cls, texts, title, outside = false) {
		if (to <= axis.from || from >= axis.to) {
			return null;
		}

		const left = axis.x(from);
		const width = axis.x(to) - left;
		const el = TelemetryQueryPreview.el;
		const segment = el('div', `tqp-seg ${cls}`, texts.length > 0
			? [el('span', 'tqp-seg-main', texts[0]), texts[1] !== undefined ? el('span', 'tqp-seg-time', texts[1]) : null]
			: null,
			{style: `left: ${left}%; width: ${width}%`, title}
		);

		if (from < axis.from) {
			segment.classList.add('tqp-clipped');
		}

		if (outside) {
			segment.dataset.outside = '';
		}

		track.append(segment);

		return segment;
	}

	/**
	 * Repeat "image" every "period" seconds over a bar of "span" seconds (and "px" pixels), aligned to its right
	 * end. Too fine patterns are left out.
	 */
	static pattern(segment, period, span, px, image) {
		if (segment !== null && period / span * px >= 2) {
			segment.style.backgroundImage = image;
			segment.style.backgroundSize = `${period / span * 100}% 100%`;
			segment.style.backgroundPosition = 'right';
		}
	}

	placeholder(track, axis, now, time_shift) {
		if (time_shift > 0) {
			track.append(TelemetryQueryPreview.el('div', 'tqp-seg tqp-shift-ghost', null, {
				style: `left: ${axis.x(now - time_shift)}%; width: ${axis.x(now) - axis.x(now - time_shift)}%`,
				title: 'Time shift: not collected yet'
			}));
		}
	}

	/**
	 * Clock times under the bars, with the date at midnight and "now" at the right end.
	 */
	axisRow(axis, now, fmt) {
		const el = TelemetryQueryPreview.el;
		const with_seconds = axis.step < 60 || now % 60 !== 0;
		const time = new Intl.DateTimeFormat(undefined, {
			hour: '2-digit', minute: '2-digit', ...(with_seconds ? {second: '2-digit'} : {}), hour12: false
		});
		const date = new Intl.DateTimeFormat(undefined, {month: 'short', day: 'numeric'});
		const ticks = axis.ticks.map(tick => {
			const midnight = TelemetryQueryPreview.isMidnight(tick);

			return el('span', `tqp-tick${midnight ? ' tqp-tick-day' : ''}`,
				el('span', 'tqp-tick-label', midnight ? date.format(new Date(tick * 1000)) : time.format(new Date(tick * 1000))),
				{style: `left: ${axis.x(tick)}%`}
			);
		});

		return el('div', 'tqp-axis', [
			...ticks,
			el('span', 'tqp-axis-now', ['now ', el('strong', null, fmt(now))], {title: 'Next run (example)'})
		]);
	}

	/**
	 * Linear time axis ending at "now", at least "min_span" long, rounded up to whole ticks. Ticks fall on round
	 * local clock times and are at least MIN_TICK_PX apart.
	 */
	static makeAxis(to, min_span, width) {
		const max_ticks = Math.max(Math.floor(width / TelemetryQueryPreview.MIN_TICK_PX), 2);
		const steps = TelemetryQueryPreview.TICK_STEPS;
		const step = steps.find(s => min_span / s <= max_ticks)
			?? steps[steps.length - 1] * Math.ceil(min_span / max_ticks / steps[steps.length - 1]);
		const span = Math.ceil(min_span / step) * step;
		const from = to - span;
		const offset = -new Date(to * 1000).getTimezoneOffset() * 60;
		const ticks = [];

		for (let t = Math.floor((from + offset) / step) * step - offset + step; t < to; t += step) {
			ticks.push(t);
		}

		return {from, to, span, step, ticks, x: t => (Math.min(Math.max(t, from), to) - from) / span * 100};
	}

	static isMidnight(t) {
		const d = new Date(t * 1000);

		return d.getHours() === 0 && d.getMinutes() === 0 && d.getSeconds() === 0;
	}

	static timeFormatter(now, durations) {
		const with_seconds = durations.some(d => d % 60 !== 0);
		const time = new Intl.DateTimeFormat(undefined, {
			hour: '2-digit', minute: '2-digit', ...(with_seconds ? {second: '2-digit'} : {}), hour12: false
		});
		const date = new Intl.DateTimeFormat(undefined, {month: 'short', day: 'numeric'});
		const today = new Date(now * 1000).toDateString();

		return (t, with_date = false) => {
			const d = new Date(t * 1000);

			return d.toDateString() === today && !with_date ? time.format(d) : `${date.format(d)} ${time.format(d)}`;
		};
	}

	static formatDuration(seconds) {
		if (seconds === 0) {
			return '0';
		}

		const units = [['w', 604800], ['d', 86400], ['h', 3600], ['m', 60], ['s', 1]];
		const parts = [];

		for (const [unit, size] of units) {
			if (seconds >= size) {
				parts.push(`${Math.floor(seconds / size)}${unit}`);
				seconds %= size;
			}
		}

		return parts.join(' ');
	}

	static el(tag, cls = null, children = null, attributes = {}) {
		const node = document.createElement(tag);

		if (cls !== null) {
			node.className = cls;
		}

		for (const [name, value] of Object.entries(attributes)) {
			node.setAttribute(name, value);
		}

		for (const child of [].concat(children ?? [])) {
			if (child !== null && child !== undefined) {
				node.append(child instanceof Node ? child : String(child));
			}
		}

		return node;
	}
}

(() => {
	const start = () => {
		TelemetryQueryPreview.scan();

		new MutationObserver(mutations => {
			if (mutations.some(m => m.addedNodes.length > 0)) {
				TelemetryQueryPreview.scan();
			}
		}).observe(document.body, {childList: true, subtree: true});
	};

	if (document.readyState === 'loading') {
		document.addEventListener('DOMContentLoaded', start);
	}
	else {
		start();
	}
})();
