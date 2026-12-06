// Source-pinned DOM expression: BuildD160PostConfirmScript at v195 48c5ccfe8f8c10787eb9ff2961cfb265bb18ee6c.
(() => {
              const token = '__SUPRA_TOKEN__';
              const targets = [__SUPRA_CODES_JSON__];
              const visible = e => !!e && !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length);
              const docs = [];
              const seen = new Set();
              const addDoc = d => {
                if (!d || seen.has(d) || docs.length >= 8) return;
                seen.add(d); docs.push(d);
                for (const frame of [...d.querySelectorAll('iframe')]) {
                  try { if (frame.contentDocument) addDoc(frame.contentDocument); } catch (_) {}
                }
              };
              addDoc(document);
              const norm = v => String(v || '').replace(/[\u200B-\u200D\uFEFF]/g,' ').replace(/\s+/g,' ').trim();
              const terminalSelector = '.toast-success,.alert-success,.swal2-success,.toast-error,.alert-danger,.alert-error,.swal2-error,[role=alert]';
              const allTerminal = docs.flatMap(d => [...d.querySelectorAll(terminalSelector)]).filter(visible);
              const fresh = selector => docs.flatMap(d => [...d.querySelectorAll(selector)])
                .filter(visible)
                .filter(e => {
                  if (e.getAttribute('data-supra-d160-baseline') !== token) return true;
                  const before = e.getAttribute('data-supra-d160-baseline-text') || '';
                  const now = norm(e.innerText || e.textContent || '');
                  return now !== before;
                });
              const success = fresh('.toast-success,.alert-success,.swal2-success,[role=alert]');
              const errors = fresh('.toast-error,.alert-danger,.alert-error,.swal2-error,[role=alert]');
              const sameBaseline = allTerminal.filter(e => {
                if (e.getAttribute('data-supra-d160-baseline') !== token) return false;
                const before = e.getAttribute('data-supra-d160-baseline-text') || '';
                const now = norm(e.innerText || e.textContent || '');
                return now === before;
              });
              const mutatedBaseline = allTerminal.filter(e => {
                if (e.getAttribute('data-supra-d160-baseline') !== token) return false;
                const before = e.getAttribute('data-supra-d160-baseline-text') || '';
                const now = norm(e.innerText || e.textContent || '');
                return now !== before;
              });
              const newTerminal = allTerminal.filter(e => e.getAttribute('data-supra-d160-baseline') !== token);
              const successText = success.map(e => (e.innerText || e.textContent || '')).join(' ').toLowerCase();
              const errorText = errors.map(e => (e.innerText || e.textContent || '')).join(' ').toLowerCase();
              const successWord = successText.includes('thành công') || successText.includes('success');
              const rejectWord = errorText.includes('thất bại') || errorText.includes('không thể') || errorText.includes('error');

              const rows = docs.flatMap(d => [...d.querySelectorAll('tr,[role=row]')]).filter(visible);
              let confirmedMarkerTargetCount = 0;
              for (const code of targets) {
                const matches = rows.filter(row => {
                  const found = [...new Set(((row.innerText || row.textContent || '').toUpperCase().match(/\bPL[0-9]+\b/g) || []))];
                  return found.includes(code);
                });
                if (matches.length !== 1) continue;
                const row = matches[0];
                const boxes = [...row.querySelectorAll('input[type=checkbox],[role=checkbox]')].filter(visible);
                if (boxes.length > 1) continue;
                const box = boxes.length === 1 ? boxes[0] : null;
                const boxDisabled = !box || box.disabled ||
                  box.getAttribute('aria-disabled') === 'true';
                const rowReclaimAction = [...row.querySelectorAll(
                  'button,a,[role=button],input[type=button],input[type=submit]')]
                    .filter(visible)
                    .some(e => norm(e.innerText || e.value || e.textContent) ===
                      'Xác nhận lấy lại hàng');
                // E140: use exactly the same same-row proof as the initial
                // checkbox classification; do not inspect unrelated text.
                if (boxDisabled && rowReclaimAction) confirmedMarkerTargetCount++;
              }
              return JSON.stringify({
                success:successWord,
                rejected:rejectWord,
                allTargetsConfirmed:targets.length > 0 && confirmedMarkerTargetCount === targets.length,
                confirmedMarkerTargetCount:confirmedMarkerTargetCount,
                freshSuccessCount:success.length,
                freshErrorCount:errors.length,
                visibleTerminalCount:allTerminal.length,
                sameBaselineCount:sameBaseline.length,
                mutatedBaselineCount:mutatedBaseline.length,
                newTerminalCount:newTerminal.length
              });
            })()
