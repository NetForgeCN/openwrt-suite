'use strict';
'require view';
'require dom';
'require fs';
'require poll';
'require rpc';
'require uci';
'require ui';
'require form';

var callServiceList = rpc.declare({
	object: 'service',
	method: 'list',
	params: ['name'],
	expect: { '': {} }
});

/* Security: Lucky's built-in default credential is 666/666. Never display it,
 * never offer a one-click reset back to it, and refuse WAN exposure while the
 * current credential is still weak. The browser checks below are a first line
 * of defence; the authoritative gates live in /usr/libexec/lucky-gate, which
 * is the only target the rpcd ACL allows for -baseConfInfo / -setconf. It
 * redacts AdminPassword from read responses and adds a server-computed
 * WeakCredential flag. */
var WEAK_PASSWORDS = [
	'', '666', '666666', '66666666', '123', '123456', '12345678', '123456789',
	'admin', 'admin123', 'password', 'password123', 'root', 'root123',
	'lucky', 'lucky666', 'qwerty', 'abc123', '111111', '000000'
];

function isWeakPassword(pw) {
	if (pw === null || pw === undefined)
		return true;
	var s = String(pw);
	if (WEAK_PASSWORDS.indexOf(s.toLowerCase()) !== -1)
		return true;
	if (s.length < 8)
		return true;
	if (/^\d+$/.test(s))
		return true;
	if (/^(.)\1+$/.test(s))
		return true;
	return false;
}

/* Only for validating a pair the user just typed. Never apply this to a pair
 * read back from -baseConfInfo: the core returns neither field. */
function isWeakCredential(account, password) {
	if (isWeakPassword(password))
		return true;
	var a = (account === null || account === undefined) ? '' : String(account).toLowerCase();
	if (!a || WEAK_PASSWORDS.indexOf(a) !== -1)
		return true;
	if (a === String(password).toLowerCase())
		return true;
	return false;
}

/* L.resolveDefault() silently swallows every failure. Keep the fallback
 * behaviour, but leave a diagnostic in the browser console so a broken ACL or
 * a missing binary is not indistinguishable from an offline device. */
function resolveWithLog(promise, fallback, label) {
	return Promise.resolve(promise).catch(function(e) {
		console.warn('lucky: ' + label + ' failed', e);
		return fallback;
	});
}

var STYLE_CSS = [
	'.lucky-panel { margin-bottom: 18px; }',
	'.lucky-inline { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; min-height: 30px; }',
	'.lucky-badge {',
	'	display: inline-flex; align-items: center; padding: 3px 10px; border-radius: 999px;',
	'	font-weight: 600; font-size: 12px; line-height: 1.4; border: 1px solid transparent;',
	'}',
	'.lucky-badge.success { background: rgba(40, 167, 69, 0.15); color: #2fb344; border-color: rgba(40, 167, 69, 0.35); }',
	'.lucky-badge.danger { background: rgba(220, 53, 69, 0.15); color: #e03131; border-color: rgba(220, 53, 69, 0.35); }',
	'.lucky-badge.secondary { background: rgba(108, 117, 125, 0.15); color: inherit; opacity: 0.85; border-color: rgba(108, 117, 125, 0.3); }',
	'.lucky-val-text { font-weight: 600; }',
	'.lucky-code-chip {',
	'	font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;',
	'	padding: 3px 10px; border-radius: 4px; font-size: 13px; font-weight: 600;',
	'	background: rgba(127, 127, 127, 0.12); border: 1px solid rgba(127, 127, 127, 0.25);',
	'}',
	'.lucky-admin-link {',
	'	display: inline-flex; align-items: center; gap: 6px; padding: 4px 12px;',
	'	border-radius: 5px; font-weight: 600; text-decoration: none !important;',
	'	background: rgba(13, 110, 253, 0.14); color: #2b7de9 !important;',
	'	border: 1px solid rgba(13, 110, 253, 0.35); transition: background 0.15s ease;',
	'}',
	'.lucky-admin-link:hover { background: rgba(13, 110, 253, 0.24); }',
	'.lucky-cred-intro { margin: 0 0 12px; line-height: 1.5; }',
	'.lucky-cred-banner {',
	'	display: block; padding: 10px 12px; margin-bottom: 14px; border-radius: 5px;',
	'	background: rgba(220, 53, 69, 0.12); border: 1px solid rgba(220, 53, 69, 0.35);',
	'	line-height: 1.5;',
	'}',
	'.lucky-cred-grid {',
	'	display: grid; grid-template-columns: minmax(90px, 130px) 1fr;',
	'	gap: 10px 14px; align-items: center; margin: 12px 0;',
	'}',
	'.lucky-cred-label { text-align: right; font-weight: 600; white-space: nowrap; }',
	'.lucky-cred-control { display: flex; align-items: center; gap: 6px; min-width: 0; }',
	'.lucky-cred-control input {',
	'	flex: 1 1 auto; min-width: 0; width: auto; max-width: none;',
	'	font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;',
	'}',
	'.lucky-cred-btn { flex: 0 0 auto; min-width: 32px; padding: 4px 8px; line-height: 1.2; }',
	'.lucky-cred-btn svg { width: 15px; height: 15px; display: block; fill: currentColor; }',
	'.lucky-cred-hint { margin: 4px 0 8px; font-size: 12px; opacity: 0.8; line-height: 1.5; }',
	'.lucky-cred-error { color: #e03131; margin: 8px 0; display: none; }'
].join('\n');

function getServiceStatus() {
	return resolveWithLog(callServiceList('lucky'), {}, 'service status').then(function(res) {
		var instances = res && res.lucky && res.lucky.instances;
		if (!instances)
			return false;
		return Object.keys(instances).some(function(k) {
			return instances[k] && instances[k].running === true;
		});
	});
}

function getFirstSectionId() {
	var sections = uci.sections('lucky', 'lucky');
	if (sections && sections.length > 0)
		return sections[0]['.name'];
	return null;
}

function getConfigDir() {
	var sid = getFirstSectionId();
	var dir = sid ? uci.get('lucky', sid, 'configdir') : null;
	dir = (dir && String(dir).trim()) ? String(dir).trim() : '/etc/config/lucky.daji';
	/* Mirror lucky.init's whitelist: a hand-edited UCI value must not be able
	 * to point the core at an arbitrary (or symlinked) location. */
	if (!/^\/[A-Za-z0-9\/._-]+$/.test(dir) || dir.indexOf('..') !== -1)
		return '/etc/config/lucky.daji';
	return dir;
}

function buildAdminUrl(conf) {
	if (!conf)
		return '';
	/* -baseConfInfo exposes only AdminWebListenPort. There is no
	 * AdminWebListenTLSPort field in 3.8.1, so preferring it here used to
	 * leave the link pointing at the old port after a change. */
	var isHttps = !!(conf.HttpsEnable || conf.AdminEnableTLS);
	var rawPort = conf.AdminWebListenPort || 16601;
	var port = /^\d+$/.test(String(rawPort)) ? Number(rawPort) : 16601;
	if (port < 1 || port > 65535)
		port = 16601;
	var host = window.location.hostname || '127.0.0.1';
	if (host.indexOf(':') !== -1 && host.charAt(0) !== '[')
		host = '[' + host + ']';
	var safeUrl = conf.SafeURL ? String(conf.SafeURL).trim() : '';
	/* SafeURL is a path on the router, not an absolute URL: reject protocol-
	 * relative references, backslashes and control characters. */
	if (safeUrl && !/^\/[A-Za-z0-9._~@!$&()*+,;=-]*$/.test(safeUrl))
		safeUrl = '';
	if (safeUrl.indexOf('//') === 0)
		safeUrl = '/' + safeUrl.replace(/^\/+/, '');
	return (isHttps ? 'https://' : 'http://') + host + ':' + port + safeUrl;
}

function showToast(msg, type) {
	var note = ui.addNotification(null, E('p', {}, msg), type || 'info');
	if ((!type || type === 'info') && note) {
		window.setTimeout(function() {
			if (note && note.parentNode)
				note.parentNode.removeChild(note);
		}, 3500);
	}
}

function runGate(args, label) {
	return fs.exec('/usr/libexec/lucky-gate', args).then(function(res) {
		if (!res || res.code !== 0) {
			var errMsg = (res && (res.stderr || res.stdout)) ? (res.stderr || res.stdout).trim() : '';
			return Promise.reject(new Error(errMsg || label || _('Command execution failed.')));
		}
		return res;
	});
}

function setLuckyConf(configDir, key, value) {
	/* The core's -setconf argv is never exposed to a LuCI session directly:
	 * lucky-gate validates the key/value and enforces credential + WAN gates. */
	var args = ['set', key, value === null || value === undefined ? '' : String(value), configDir];
	return runGate(args, _('Command execution failed.'));
}

function randomInt(max) {
	if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
		var buf = new Uint32Array(1);
		var limit = 4294967296 - (4294967296 % max);
		do { window.crypto.getRandomValues(buf); } while (buf[0] >= limit);
		return buf[0] % max;
	}
	return Math.floor(Math.random() * max);
}

function randomString(length, alphabet) {
	var out = '';
	for (var i = 0; i < length; i++)
		out += alphabet.charAt(randomInt(alphabet.length));
	return out;
}

function randomAccount() {
	return 'adm' + randomString(10, 'abcdefghijkmnopqrstuvwxyz23456789');
}

function randomPassword() {
	/* Guarantee one character from every class, then shuffle the result. */
	var chars = [
		randomString(1, 'ABCDEFGHJKLMNPQRSTUVWXYZ'),
		randomString(1, 'abcdefghijkmnopqrstuvwxyz'),
		randomString(1, '23456789'),
		randomString(1, '!@#_-')
	].concat(randomString(16, 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789').split(''));
	for (var i = chars.length - 1; i > 0; i--) {
		var j = randomInt(i + 1);
		var tmp = chars[i];
		chars[i] = chars[j];
		chars[j] = tmp;
	}
	return chars.join('');
}

var EYE_OPEN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5C7 5 3 9.5 2 12c1 2.5 5 7 10 7s9-4.5 10-7C21 9.5 17 5 12 5zm0 11a4 4 0 1 1 0-8 4 4 0 0 1 0 8zm0-1.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z"/></svg>';
var EYE_CLOSED = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.3 2 2 3.3l4.2 4.2C4.7 8.7 3.2 10.4 2 12c1 2.5 5 7 10 7 1.7 0 3.3-.4 4.7-1.1l3.9 3.9 1.3-1.3L3.3 2zm8.7 14c-2.8 0-5-2.2-5-5 0-.8.2-1.5.5-2.2l7.7 7.7c-.8.3-1.5.5-2.2.5zm6.4-2.3-1.4-1.4c.3-.7.5-1.5.5-2.3 0-2.8-2.2-5-5-5-.8 0-1.6.2-2.3.5L8.9 5C10.2 4.4 11.6 4 13 4c5 0 9 4.5 10 7-.4 1-1.5 2.5-3 3.7z"/></svg>';

function svgIcon(html) {
	var node = E('span');
	node.innerHTML = html;
	return node;
}

function eyeToggle(input) {
	var btn = E('button', {
		'type': 'button',
		'class': 'btn lucky-cred-btn',
		'title': _('Show password'),
		'aria-label': _('Show password'),
		'aria-pressed': 'false'
	}, [svgIcon(EYE_OPEN)]);

	btn.addEventListener('click', function(ev) {
		ev.preventDefault();
		var wasShown = (input.type === 'text');
		input.type = wasShown ? 'password' : 'text';
		btn.innerHTML = wasShown ? EYE_OPEN : EYE_CLOSED;
		var label = wasShown ? _('Show password') : _('Hide password');
		btn.title = label;
		btn.setAttribute('aria-label', label);
		btn.setAttribute('aria-pressed', wasShown ? 'false' : 'true');
		input.focus();
	});
	return btn;
}

function queryLuckyData() {
	var configDir = getConfigDir();

	return Promise.all([
		getServiceStatus(),
		resolveWithLog(fs.stat('/usr/bin/lucky'), null, 'binary stat'),
		resolveWithLog(fs.exec('/usr/bin/luckyarch'), null, 'arch detection'),
		resolveWithLog(fs.exec('/usr/bin/lucky', ['-info']), null, 'core info')
	]).then(function(res) {
		var running = res[0];
		var binStat = res[1];
		var archRes = res[2];
		var infoRes = res[3];
		var arch = (archRes && archRes.code === 0 && archRes.stdout) ? archRes.stdout.trim() : '-';
		var installed = !!(binStat && infoRes && infoRes.code === 0 && infoRes.stdout && infoRes.stdout.trim());

		if (!installed) {
			return {
				running: running,
				installed: false,
				arch: arch,
				detail: null,
				baseConf: null,
				configDir: configDir
			};
		}

		var detail = null;
		try {
			detail = JSON.parse(infoRes.stdout.trim());
		} catch (e) {}

		return resolveWithLog(
			runGate(['info', configDir], _('Cannot read Lucky configuration')),
			null, 'base configuration'
		).then(function(confRes) {
			var baseConf = null;
			try {
				if (confRes && confRes.code === 0 && confRes.stdout) {
					var parsed = JSON.parse(confRes.stdout.trim());
					baseConf = parsed ? (parsed.BaseConfigure || null) : null;
				}
			} catch (e) {}

			return {
				running: running,
				installed: true,
				arch: arch,
				detail: detail,
				baseConf: baseConf,
				configDir: configDir
			};
		});
	});
}

return view.extend({
	load: function() {
		return uci.load('lucky').then(function() {
			return queryLuckyData();
		});
	},

	render: function(initialState) {
		var self = this;
		var state = initialState || {
			running: false,
			installed: false,
			arch: '-',
			detail: null,
			baseConf: null,
			configDir: '/etc/config/lucky.daji'
		};

		var unmountedPolls = 0;

		var refs = {
			installStatus: E('div', { 'class': 'lucky-inline', 'role': 'status', 'aria-live': 'polite' }),
			runStatus: E('div', { 'class': 'lucky-inline', 'role': 'status', 'aria-live': 'polite' }),
			arch: E('div', { 'class': 'lucky-inline' }),
			version: E('div', { 'class': 'lucky-inline' }),
			compileTime: E('div', { 'class': 'lucky-inline' }),
			adminLink: E('div', { 'class': 'lucky-inline' }),
			loginInfo: E('div', { 'class': 'lucky-inline' }),
			httpPort: E('div', { 'class': 'lucky-inline' }),
			safeUrl: E('div', { 'class': 'lucky-inline' }),
			allowInternet: E('div', { 'class': 'lucky-inline' })
		};

		function refreshAll() {
			/* Never uci.unload() here: these dashboard buttons edit the Lucky
			 * core's own config file, not UCI, but the Basic Settings form is
			 * on the same page. Dropping the loaded UCI map would silently
			 * discard edits the user has not saved yet. uci.load() is enough
			 * to keep the badge state in sync. */
			return resolveWithLog(uci.load('lucky'), null, 'UCI reload')
				.then(function() { return queryLuckyData(); })
				.then(function(nextState) {
					state = nextState;
					renderDashboard();
				});
		}

		function syncEnabledCheckbox(enabledVal) {
			var sid = getFirstSectionId();
			if (!sid)
				return;
			var cb = document.getElementById('cbid.lucky.' + sid + '.enabled');
			if (cb && cb.type === 'checkbox')
				cb.checked = (enabledVal === '1');
		}

		function runServiceAction(action, skipConfirm) {
			var confirmMessages = {
				start: _('Are you sure you want to start the Lucky service?'),
				stop: _('Are you sure you want to stop the Lucky service?'),
				restart: _('Are you sure you want to restart the Lucky service?')
			};

			var execute = function() {
				ui.showModal(_('Applying changes'), [
					E('p', { 'class': 'spinning' }, _('Processing Lucky service action, please wait...'))
				]);

				var sid = getFirstSectionId();
				var enabledTarget = (action === 'stop') ? '0' : '1';
				var uciChain = Promise.resolve();

				if (sid) {
					uci.set('lucky', sid, 'enabled', enabledTarget);
					/* Save only. uci.apply() fires procd's reload trigger for
					 * "lucky", which runs stop+start behind our back and races
					 * the explicit action below. */
					uciChain = uci.save();
				}

				return uciChain
					.then(function() {
						return serviceAction(action);
					})
					.then(function() {
						syncEnabledCheckbox(enabledTarget);
						return new Promise(function(resolve) {
							window.setTimeout(resolve, 800);
						});
					})
					.then(function() {
						return refreshAll();
					})
					.then(function() {
						ui.hideModal();
					})
					.catch(function(err) {
						ui.hideModal();
						showToast(_('Service operation failed: ') + (err.message || err), 'danger');
					});
			};

			if (skipConfirm)
				return execute();

			ui.showModal(_('Confirm Operation'), [
				E('p', {}, confirmMessages[action] || _('Confirm action?')),
				E('div', { 'class': 'right' }, [
					E('button', {
						'class': 'btn',
						'click': ui.hideModal
					}, _('Cancel')),
					' ',
					E('button', {
						'class': 'btn ' + (action === 'stop' ? 'cbi-button-remove' : 'cbi-button-action'),
						'click': function() {
							ui.hideModal();
							execute();
						}
					}, _('Confirm'))
				])
			]);
		}

		function serviceAction(action) {
			/* fs.exec resolves even when the init script exits non-zero; only
			 * res.code tells us whether stop/start actually happened. */
			return fs.exec('/etc/init.d/lucky', [action]).then(function(res) {
				if (!res || res.code !== 0) {
					var msg = (res && (res.stderr || res.stdout)) ? (res.stderr || res.stdout).trim() : '';
					throw new Error(msg || _('Lucky service action failed: ') + action);
				}
				return res;
			});
		}

		function applyConfAndReload(promiseFactory) {
			/* Lucky's -setconf starts its own host and takes an exclusive lock
			 * on the config directory. With the daemon up it fails with
			 * "configuration directory is already in use by another Lucky
			 * process ... context deadline exceeded".
			 *
			 * Always stop and wait, even when state.running says false: that
			 * flag comes from ubus service.list, which can lag or omit the
			 * instance, and a stale core would still hold the lock. Starting
			 * afterwards is safe - lucky.init refuses to start when UCI has
			 * enabled=0. */
			ui.showModal(_('Saving Configuration'), [
				E('p', { 'class': 'spinning' }, _('Updating Lucky configuration, please wait...'))
			]);

			return serviceAction('stop')
				.then(function() {
					return runGate(['wait-idle', state.configDir], _('Lucky service did not stop in time'));
				})
				.then(promiseFactory)
				.then(function() {
					return serviceAction('start');
				})
				.then(function() {
					return new Promise(function(resolve) {
						window.setTimeout(resolve, 900);
					});
				})
				.then(function() {
					return refreshAll();
				})
				.then(function() {
					ui.hideModal();
					showToast(_('Configuration updated successfully.'), 'info');
				})
				.catch(function(err) {
					ui.hideModal();
					showToast(_('Update failed: ') + (err.message || err), 'danger');
					/* A failed write must not leave the service down. */
					return serviceAction('start')
						.then(function() { return refreshAll(); })
						.catch(function() { return null; });
				});
		}

		function openPortModal() {
			var curPort = String((state.baseConf && state.baseConf.AdminWebListenPort) || 16601);
			var inputEl = E('input', {
				'type': 'number',
				'class': 'cbi-input-text',
				'min': '1',
				'max': '65535',
				'value': curPort,
				'style': 'width: 100%; max-width: 240px;'
			});
			var errEl = E('div', { 'style': 'color: #e03131; margin-top: 6px; display: none;' });

			var submit = function() {
				var raw = (inputEl.value || '').trim();
				var num = Number(raw);
				if (!/^\d+$/.test(raw) || num < 1 || num > 65535) {
					errEl.textContent = _('Invalid port number. Please enter an integer between 1 and 65535.');
					errEl.style.display = 'block';
					return;
				}
				if (raw === curPort) {
					ui.hideModal();
					return;
				}
				ui.hideModal();
				applyConfAndReload(function() {
					return setLuckyConf(state.configDir, 'AdminWebListenPort', raw);
				});
			};

			inputEl.addEventListener('keydown', function(ev) {
				if (ev.key === 'Enter') {
					ev.preventDefault();
					submit();
				}
			});

			ui.showModal(_('Change Admin Web Port'), [
				E('p', {}, _('Enter a new HTTP/HTTPS listening port (1 - 65535) for the Lucky admin panel:')),
				E('div', { 'style': 'margin: 10px 0;' }, [inputEl, errEl]),
				E('div', { 'class': 'right' }, [
					E('button', { 'class': 'btn', 'click': ui.hideModal }, _('Cancel')),
					' ',
					E('button', { 'class': 'btn cbi-button-positive', 'click': submit }, _('Save'))
				])
			]);
			inputEl.focus();
		}

		function openSafeUrlModal() {
			var curUrl = (state.baseConf && state.baseConf.SafeURL) ? String(state.baseConf.SafeURL) : '';
			var inputEl = E('input', {
				'type': 'text',
				'class': 'cbi-input-text',
				'placeholder': '/lucky',
				'value': curUrl,
				'style': 'width: 100%; max-width: 300px;'
			});
			var errEl = E('div', { 'style': 'color: #e03131; margin-top: 6px; display: none;' });

			var submit = function() {
				var val = (inputEl.value || '').trim();
				/* Keep this character set identical to lucky-gate's SetSafeURL
				 * whitelist; a mismatch made "clear Safe URL" always fail
				 * with an opaque server-side error. */
				if (val !== '' && !/^\/[A-Za-z0-9._~@!$&()*+,;=-]*$/.test(val)) {
					errEl.textContent = _('Safe URL must start with "/" and contain only valid URL characters, or be left empty to disable.');
					errEl.style.display = 'block';
					return;
				}
				if (val === curUrl) {
					ui.hideModal();
					return;
				}
				ui.hideModal();
				applyConfAndReload(function() {
					return setLuckyConf(state.configDir, 'SetSafeURL', val);
				});
			};

			inputEl.addEventListener('keydown', function(ev) {
				if (ev.key === 'Enter') {
					ev.preventDefault();
					submit();
				}
			});

			ui.showModal(_('Change Safe URL'), [
				E('p', {}, _('Leave empty to disable Safe URL, or enter a custom entry path starting with "/" (e.g. /lucky):')),
				E('div', { 'style': 'margin: 10px 0;' }, [inputEl, errEl]),
				E('div', { 'class': 'right' }, [
					E('button', { 'class': 'btn', 'click': ui.hideModal }, _('Cancel')),
					' ',
					E('button', { 'class': 'btn cbi-button-positive', 'click': submit }, _('Save'))
				])
			]);
			inputEl.focus();
		}

		function openSetAuthModal(firstLogin) {
			var curAccount = (state.baseConf && state.baseConf.AdminAccount) || '';
			var accountInput = E('input', {
				'type': 'text', 'class': 'cbi-input-text', 'value': curAccount,
				'placeholder': 'admxxxxxxxxxx', 'autocomplete': 'off', 'spellcheck': 'false'
			});
			var pwInput = E('input', {
				'type': 'password', 'class': 'cbi-input-text', 'value': '',
				'autocomplete': 'new-password', 'spellcheck': 'false'
			});
			var pwConfirmInput = E('input', {
				'type': 'password', 'class': 'cbi-input-text', 'value': '',
				'autocomplete': 'new-password', 'spellcheck': 'false'
			});
			var errEl = E('div', { 'class': 'lucky-cred-error', 'role': 'alert' });

			var fail = function(msg) {
				errEl.textContent = msg;
				errEl.style.display = 'block';
			};

			var genAccountBtn = E('button', {
				'type': 'button', 'class': 'btn lucky-cred-btn',
				'title': _('Generate random account'),
				'click': function(ev) {
					ev.preventDefault();
					accountInput.value = randomAccount();
					errEl.style.display = 'none';
				}
			}, _('Random'));
			var genPasswordBtn = E('button', {
				'type': 'button', 'class': 'btn lucky-cred-btn',
				'title': _('Generate random password'),
				'click': function(ev) {
					ev.preventDefault();
					pwInput.value = randomPassword();
					pwConfirmInput.value = pwInput.value;
					errEl.style.display = 'none';
				}
			}, _('Random'));

			var grid = E('div', { 'class': 'lucky-cred-grid' }, [
				E('div', { 'class': 'lucky-cred-label' }, _('Account')),
				E('div', { 'class': 'lucky-cred-control' }, [accountInput, genAccountBtn]),
				E('div', { 'class': 'lucky-cred-label' }, _('New password')),
				E('div', { 'class': 'lucky-cred-control' }, [pwInput, genPasswordBtn, eyeToggle(pwInput)]),
				E('div', { 'class': 'lucky-cred-label' }, _('Confirm password')),
				E('div', { 'class': 'lucky-cred-control' }, [pwConfirmInput, eyeToggle(pwConfirmInput)])
			]);

			var submit = function() {
				errEl.style.display = 'none';
				var account = String(accountInput.value || '').trim();
				var password = String(pwInput.value || '');
				var confirm = String(pwConfirmInput.value || '');

				if (account.length < 3 || WEAK_PASSWORDS.indexOf(account.toLowerCase()) !== -1)
					return fail(_('Account must not be empty or a well-known default.'));
				if (isWeakPassword(password))
					return fail(_('Password must be at least 8 characters and must not be a well-known default, all digits, or a repeated character.'));
				if (password === account)
					return fail(_('Password must differ from the account.'));
				if (password !== confirm)
					return fail(_('Passwords do not match.'));

				ui.hideModal();
				applyConfAndReload(function() {
					return setLuckyConf(state.configDir, 'AdminAccount', account)
						.then(function() {
							return setLuckyConf(state.configDir, 'AdminPassword', password);
						})
						.then(function() {
							return runGate(['ack-first-login', state.configDir],
								_('Credentials were saved but the first-login marker could not be cleared.'));
						});
				});
			};

			var content = [];
			if (firstLogin) {
				content.push(E('div', { 'class': 'lucky-cred-banner' },
					_('First login: set your own admin account and password before using the Lucky admin panel. A random temporary credential has been installed, so the built-in 666/666 login no longer works. The temporary credential is stored root-only at /etc/lucky-initial-credentials.')));
			}
			content.push(E('p', { 'class': 'lucky-cred-intro' },
				_('Use the Random buttons to generate a strong pair, or enter your own. The eye buttons reveal a password while you check it. The built-in 666/666 default is never accepted here.')));
			content.push(grid);
			content.push(E('div', { 'class': 'lucky-cred-hint' },
				_('Account: at least 3 characters, not a well-known default. Password: at least 8 characters, mixed, not all digits and different from the account.')));
			content.push(errEl);
			content.push(E('div', { 'class': 'right' }, [
				E('button', { 'type': 'button', 'class': 'btn', 'click': ui.hideModal }, _('Cancel')),
				' ',
				E('button', { 'type': 'button', 'class': 'btn cbi-button-positive', 'click': submit }, _('Save'))
			]));

			ui.showModal(firstLogin ? _('First login: set credentials') : _('Set Login Credentials'), content);
			accountInput.focus();
		}

		function openToggleInternetModal(enable) {
			if (enable) {
				/* Lucky 3.8.1's -baseConfInfo does not return AdminAccount or
				 * AdminPassword, so a browser-side isWeakCredential(conf.*)
				 * check would see two undefined values and refuse every time.
				 * lucky-gate computes the flag from its root-only state file. */
				var conf = state.baseConf || {};
				if (!state.baseConf || conf.WeakCredential === true || conf.WeakCredential === 'true') {
					showToast(_('Refusing to expose the Lucky admin panel to WAN while the built-in or a weak credential is active. Set a strong account and password first.'), 'danger');
					return;
				}
			}

			var promptText = enable
				? _('Are you sure you want to enable external (WAN) access to the Lucky admin panel? The current credential passed the weak-password check, but WAN exposure remains high risk; consider a firewall restriction or a safe URL.')
				: _('Are you sure you want to disable external (WAN) access to the Lucky admin panel?');

			ui.showModal(_('Confirm Operation'), [
				E('p', {}, promptText),
				E('div', { 'class': 'right' }, [
					E('button', { 'class': 'btn', 'click': ui.hideModal }, _('Cancel')),
					' ',
					E('button', {
						'class': 'btn ' + (enable ? 'cbi-button-apply' : 'cbi-button-remove'),
						'click': function() {
							ui.hideModal();
							applyConfAndReload(function() {
								return setLuckyConf(state.configDir, 'AllowInternetaccess', enable ? 'true' : 'false');
							});
						}
					}, _('Confirm'))
				])
			]);
		}

		function renderRunStatusAndLink() {
			if (!state.installed) {
				dom.content(refs.runStatus, E('span', { 'class': 'lucky-badge danger' }, _('Not installed')));
				dom.content(refs.adminLink, E('span', { 'class': 'lucky-badge secondary' }, _('Not available')));
				return;
			}

			if (state.running) {
				dom.content(refs.runStatus, [
					E('span', { 'class': 'lucky-badge success' }, _('The Lucky service is running.')),
					E('button', {
						'type': 'button',
						'class': 'btn cbi-button cbi-button-reload',
						'click': function() { runServiceAction('restart', false); }
					}, _('Restart')),
					E('button', {
						'type': 'button',
						'class': 'btn cbi-button cbi-button-remove',
						'click': function() { runServiceAction('stop', false); }
					}, _('Stop'))
				]);

				var adminUrl = buildAdminUrl(state.baseConf || {});
				dom.content(refs.adminLink, E('a', {
					'class': 'lucky-admin-link',
					'href': adminUrl,
					'target': '_blank',
					'rel': 'noopener noreferrer'
				}, [
					adminUrl,
					E('span', { 'aria-hidden': 'true' }, '↗')
				]));
			} else {
				dom.content(refs.runStatus, [
					E('span', { 'class': 'lucky-badge danger' }, _('The Lucky service is not running.')),
					E('button', {
						'type': 'button',
						'class': 'btn cbi-button cbi-button-apply',
						'click': function() { runServiceAction('start', false); }
					}, _('Start'))
				]);
				dom.content(refs.adminLink, E('span', { 'class': 'lucky-badge danger' }, _('Service is stopped')));
			}
		}

		function renderDashboard() {
			dom.content(refs.arch, E('span', { 'class': 'lucky-val-text' }, state.arch || '-'));

			var latestBtn = E('button', {
				'type': 'button',
				'class': 'btn cbi-button cbi-button-action',
				'click': function() {
					window.open('https://release.66666.host/', '_blank', 'noopener,noreferrer');
				}
			}, _('Check Latest Version'));

			if (!state.installed) {
				var notInst = function() {
					return E('span', { 'class': 'lucky-badge danger' }, _('Not installed'));
				};
				dom.content(refs.installStatus, notInst());
				dom.content(refs.version, [notInst(), latestBtn]);
				dom.content(refs.compileTime, notInst());
				dom.content(refs.loginInfo, notInst());
				dom.content(refs.httpPort, notInst());
				dom.content(refs.safeUrl, notInst());
				dom.content(refs.allowInternet, notInst());
				renderRunStatusAndLink();
				return;
			}

			var detail = state.detail || {};
			var conf = state.baseConf || {};

			dom.content(refs.installStatus, E('span', { 'class': 'lucky-badge success' }, _('Installed')));
			dom.content(refs.version, [
				E('span', { 'class': 'lucky-val-text' }, detail.Version || '-'),
				latestBtn
			]);
			dom.content(refs.compileTime, E('span', { 'class': 'lucky-val-text' }, detail.Date || '-'));

			var firstLogin = (conf.FirstLoginRequired === true || conf.FirstLoginRequired === 'true');
			/* Unknown configuration is treated as weak, but never override a
			 * strong flag with a browser-side guess: the core hides both
			 * credential fields from -baseConfInfo. */
			var weakAuth = firstLogin || !state.baseConf ||
				(conf.WeakCredential === true || conf.WeakCredential === 'true');
			var authLabel = firstLogin
				? _('First login: set credentials now')
				: (weakAuth ? _('Weak credential (built-in default or too simple)') : _('Strong credential configured'));
			dom.content(refs.loginInfo, [
				E('span', { 'class': 'lucky-badge ' + (weakAuth ? 'danger' : 'success') }, authLabel),
				' ',
				E('button', {
					'type': 'button',
					'class': 'btn cbi-button cbi-button-edit',
					'click': function() { openSetAuthModal(false); }
				}, _('Set credentials'))
			]);

			dom.content(refs.httpPort, [
				E('span', { 'class': 'lucky-code-chip' }, String(conf.AdminWebListenPort || 16601)),
				E('button', {
					'type': 'button',
					'class': 'btn cbi-button cbi-button-edit',
					'click': openPortModal
				}, _('Change'))
			]);

			var safeUrlDisplay = conf.SafeURL ? String(conf.SafeURL) : _('Not set');
			dom.content(refs.safeUrl, [
				E('span', { 'class': 'lucky-code-chip' }, safeUrlDisplay),
				E('button', {
					'type': 'button',
					'class': 'btn cbi-button cbi-button-edit',
					'click': openSafeUrlModal
				}, _('Change'))
			]);

			var allowWan = !!conf.AllowInternetaccess;
			dom.content(refs.allowInternet, [
				E('span', { 'class': 'lucky-badge ' + (allowWan ? 'success' : 'danger') },
					allowWan ? _('Allowed') : _('Disallowed')),
				E('button', {
					'type': 'button',
					'class': 'btn cbi-button ' + (allowWan ? 'cbi-button-remove' : 'cbi-button-apply'),
					'click': function() { openToggleInternetModal(!allowWan); }
				}, allowWan ? _('Disable') : _('Enable'))
			]);

			renderRunStatusAndLink();
		}

		function makeRow(label, fieldNode) {
			return E('div', { 'class': 'cbi-value' }, [
				E('label', { 'class': 'cbi-value-title' }, label),
				E('div', { 'class': 'cbi-value-field' }, [fieldNode])
			]);
		}

		var dashboardNode = E('div', {}, [
			E('style', { 'type': 'text/css' }, STYLE_CSS),
			E('div', { 'class': 'cbi-section lucky-panel' }, [
				E('h3', {}, _('Main Program Information')),
				makeRow(_('Installation Status'), refs.installStatus),
				makeRow(_('Lucky Status'), refs.runStatus),
				makeRow(_('Lucky Arch'), refs.arch),
				makeRow(_('Lucky Version'), refs.version),
				makeRow(_('Compilation Time'), refs.compileTime)
			]),
			E('div', { 'class': 'cbi-section lucky-panel' }, [
				E('h3', {}, _('Admin Panel Information')),
				makeRow(_('Admin Panel'), refs.adminLink),
				makeRow(_('Admin Panel Login Info'), refs.loginInfo),
				makeRow(_('Admin Web Port'), refs.httpPort),
				makeRow(_('Safe URL'), refs.safeUrl),
				makeRow(_('Allow Internet Access'), refs.allowInternet)
			])
		]);

		renderDashboard();

		/* A fresh install has a random temporary credential that the user does
		 * not know. Open the setup dialog once so first login really does
		 * require choosing an account/password instead of leaving 666/666 or
		 * an unreadable generated secret in place. */
		var firstLoginConf = state.baseConf || {};
		if ((firstLoginConf.FirstLoginRequired === true || firstLoginConf.FirstLoginRequired === 'true') &&
		    !self._firstLoginPrompted) {
			self._firstLoginPrompted = true;
			/* No deferred timer here: renderDashboard() has already built the
		 * rows, and a timer can be lost when LuCI swaps the view. */
		openSetAuthModal(true);
		}

		function stopStatusPoll() {
			if (self._statusPollFn != null && typeof poll.remove === 'function') {
				poll.remove(self._statusPollFn);
				self._statusPollFn = null;
			}
		}

		/* LuCI's poll.add() takes and removes a callback function - it does not
		 * return a removable handle. Keep the function so we can stop the poll
		 * when the view is replaced or saved. The poller only refreshes the
		 * dashboard badge and admin link; it must never call uci.unload(),
		 * otherwise a status change would silently discard unsaved edits. */
		if (self._statusPollFn == null) {
			self._statusPollFn = function() {
				if (!refs.runStatus.parentNode) {
					/* poll.add() calls start(), which steps once synchronously.
					 * At that moment m.render() has not attached the dashboard
					 * yet, so an immediate remove() would kill the poller on
					 * its very first tick. Only give up after several detached
					 * ticks (i.e. the view really was disposed). */
					if (++unmountedPolls > 3)
						stopStatusPoll();
					return Promise.resolve();
				}
				unmountedPolls = 0;
				return getServiceStatus().then(function(running) {
					if (state.running === running)
						return;
					state.running = running;
					renderRunStatusAndLink();
				});
			};
			poll.add(self._statusPollFn, 3);
		}

		self._stopLuckyStatusPoll = stopStatusPoll;
		self._refreshLuckyDashboard = refreshAll;

		var m = new form.Map('lucky', _('Lucky'),
			_('IPv4/IPv6 port forward, DDNS, reverse proxy, Wake-on-LAN, IoT and more.'));

		var statusSec = m.section(form.NamedSection, '_status');
		statusSec.anonymous = true;
		statusSec.render = function() { return dashboardNode; };
		statusSec.parse = function() { return Promise.resolve(); };

		var s = m.section(form.TypedSection, 'lucky', _('Basic Settings'));
		s.anonymous = true;
		s.addremove = false;

		var o;

		o = s.option(form.Flag, 'enabled', _('Enable'),
			_('Enable Lucky service and start automatically on boot.'));
		o.default = '1';
		o.rmempty = false;

		o = s.option(form.Flag, 'logger', _('System Log'),
			_('Forward Lucky stdout and stderr output to system log.'));
		o.default = '1';
		o.rmempty = false;

		o = s.option(form.Value, 'configdir', _('Config dir path'),
			_('The directory path used to store Lucky configuration files.'));
		o.placeholder = '/etc/config/lucky.daji';
		o.default = '/etc/config/lucky.daji';
		o.rmempty = false;
		o.validate = function(section_id, value) {
			var v = (value || '').trim();
			if (!v)
				return _('Config directory path cannot be empty.');
			if (v.charAt(0) !== '/')
				return _('Config directory path must be an absolute path starting with "/".');
			if (v.indexOf('..') !== -1 || !/^\/[A-Za-z0-9\/._-]+$/.test(v))
				return _('Config directory path contains invalid characters.');
			return true;
		};

		return m.render();
	},

	handleSaveApply: function(ev, mode) {
		var self = this;
		return resolveWithLog(this.super('handleSaveApply', [ev, mode]), null, 'save/apply')
			.then(function() {
				if (typeof self._stopLuckyStatusPoll === 'function')
					self._stopLuckyStatusPoll();
				if (typeof self._refreshLuckyDashboard !== 'function')
					return;
				window.setTimeout(function() {
					/* Save & Apply may reload the page; never let a deferred
					 * refresh on a detached view become an unhandled error. */
					resolveWithLog(self._refreshLuckyDashboard(), null, 'post-apply refresh');
				}, 900);
			});
	}
});
