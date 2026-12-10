// Source-pinned DOM expression: BuildScanScript at v195 48c5ccfe8f8c10787eb9ff2961cfb265bb18ee6c.
(() => {
              const terms = __SUPRA_TERMS_JSON__;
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
              const rows = docs.flatMap(d => [...d.querySelectorAll('tr,[role=row]')]).filter(visible);
              const candidates = {};
              const selectable = {};
              const alreadyConfirmed = {};
              const rowOccurrences = {};
              const allCodes = [];
              for (const term of terms) { candidates[term] = []; selectable[term] = []; alreadyConfirmed[term] = []; }
              for (const row of rows) {
                const text = ((row.innerText || row.textContent) || '').toUpperCase();
                const codes = [...new Set(text.match(/\bPL[0-9]+\b/g) || [])];
                for (const code of codes) if (!allCodes.includes(code)) allCodes.push(code);
                if (!codes.length) continue;
                const native = [...row.querySelectorAll('input[type=checkbox]')].filter(visible);
                const roles = native.length ? [] : [...row.querySelectorAll('[role=checkbox]')].filter(visible);
                const boxes = native.length ? native : roles;
                const boxReady = boxes.length === 1 &&
                  !boxes[0].disabled &&
                  boxes[0].getAttribute('aria-disabled') !== 'true';
                // This is a read-only proof on the SAME unique PL row. Never click this action.
                const norm = v => String(v || '').normalize('NFC').replace(/\s+/g,' ').trim();
                const rowHasReclaimAction = !boxReady &&
                  [...row.querySelectorAll('button,a,[role=button],input[type=button],input[type=submit]')]
                    .filter(visible).some(el => norm(el.innerText || el.value || el.textContent) === 'Xác nhận lấy lại hàng');
                for (const code of codes) {
                  if (!/^PL[0-9]+$/.test(code)) continue;
                  rowOccurrences[code] = (rowOccurrences[code] || 0) + 1;
                  for (const term of terms) {
                    if (!code.endsWith(term)) continue;
                    if (!candidates[term].includes(code)) candidates[term].push(code);
                    if (boxReady && !selectable[term].includes(code)) selectable[term].push(code);
                    if (rowHasReclaimAction && !alreadyConfirmed[term].includes(code)) alreadyConfirmed[term].push(code);
                  }
                }
              }
              for (const term of terms)
                alreadyConfirmed[term] = alreadyConfirmed[term].filter(code => rowOccurrences[code] === 1);
              allCodes.sort();
              const domFingerprint = rows.length + ':' + allCodes.join(',');
              return JSON.stringify({candidates,selectable,alreadyConfirmed,domFingerprint,allCodeCount:allCodes.length});
            })()
