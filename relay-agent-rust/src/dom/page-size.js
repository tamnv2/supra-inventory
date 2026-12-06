// Source-pinned DOM expression: BuildEnsurePageSize100Script at v195 48c5ccfe8f8c10787eb9ff2961cfb265bb18ee6c.
(async () => {
              const norm = v => String(v || '').replace(/\s+/g,' ').trim();
              const fold = v => norm(v).toLowerCase();
              const visible = e => !!e && !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length);
              const docs = [];
              const seenDocs = new Set();
              const addDoc = d => {
                if (!d || seenDocs.has(d) || docs.length >= 8) return;
                seenDocs.add(d); docs.push(d);
                for (const frame of [...d.querySelectorAll('iframe')]) {
                  try { if (frame.contentDocument) addDoc(frame.contentDocument); } catch (_) {}
                }
              };
              addDoc(document);

              const labelText = 'Số dòng mỗi trang';
              const targetText = '100';
              const controlSelector = 'select,[role=combobox],mat-select,.mat-select-trigger,.mat-mdc-select-trigger';
              const allowed = /^(5|7|10|25|50|100)$/;
              const leaves = docs.flatMap(d => [...d.querySelectorAll('body *')]).filter(e =>
                visible(e) && fold(e.innerText || e.textContent) === fold(labelText) &&
                ![...e.children].some(child => visible(child) && fold(child.innerText || child.textContent) === fold(labelText)));

              if (!leaves.length) return JSON.stringify({result:'PAGE_SIZE_LABEL_NOT_FOUND'});

              const candidates = [];
              const seenControls = new Set();
              for (const label of leaves) {
                let host = label.parentElement;
                for (let depth = 1; host && depth <= 8; depth++, host = host.parentElement) {
                  const controls = [...host.querySelectorAll(controlSelector)].filter(visible);
                  for (const control of controls) {
                    if (seenControls.has(control)) continue;
                    const value = norm(control.value || control.innerText || control.textContent);
                    const aria = norm(control.getAttribute && (control.getAttribute('aria-label') || control.getAttribute('title')));
                    const semantic = allowed.test(value) ||
                      fold(aria).includes(fold(labelText)) ||
                      fold(host.innerText || host.textContent).includes(fold(labelText));
                    if (!semantic) continue;
                    seenControls.add(control);
                    candidates.push({control,depth,value});
                  }
                  if (candidates.some(x => x.depth === depth)) break;
                }
              }

              if (!candidates.length) return JSON.stringify({result:'PAGE_SIZE_CONTROL_NOT_FOUND',labels:leaves.length});

              candidates.sort((a,b) => a.depth - b.depth);
              const setNative = control => {
                const options = [...control.options].filter(o =>
                  norm(o.value) === targetText || norm(o.textContent) === targetText);
                if (options.length !== 1) return false;
                control.value = options[0].value;
                control.dispatchEvent(new Event('input',{bubbles:true}));
                control.dispatchEvent(new Event('change',{bubbles:true}));
                return true;
              };

              const current = control => norm(control.value || control.innerText || control.textContent);
              for (const candidate of candidates) {
                const control = candidate.control;
                const before = current(control);
                if (/(^|\s)100(\s|$)/.test(before))
                  return JSON.stringify({result:'ALREADY_100',candidates:candidates.length,before:before,after:before});

                let changed = false;
                if (control.tagName && control.tagName.toLowerCase() === 'select') {
                  changed = setNative(control);
                } else {
                  try { control.click(); } catch (_) { continue; }
                  let option = null;
                  const deadline = Date.now() + 2500;
                  do {
                    const options = docs.flatMap(d => [...d.querySelectorAll('[role=option],mat-option,.mat-option,.mat-mdc-option')])
                      .filter(e => visible(e) && norm(e.innerText || e.textContent) === targetText);
                    if (options.length) { option = options[0]; break; }
                    await new Promise(r => setTimeout(r,80));
                  } while (Date.now() < deadline);
                  if (option) {
                    option.click();
                    changed = true;
                  }
                }

                if (!changed) continue;
                const verifyDeadline = Date.now() + 4500;
                do {
                  await new Promise(r => setTimeout(r,100));
                  if (/(^|\s)100(\s|$)/.test(current(control))) {
                    await new Promise(r => setTimeout(r,300));
                    return JSON.stringify({result:'CHANGED_100',candidates:candidates.length,before:before,after:current(control)});
                  }
                } while (Date.now() < verifyDeadline);
              }

              return JSON.stringify({
                result:'PAGE_SIZE_100_VERIFY_FAILED',
                labels:leaves.length,
                candidates:candidates.length,
                values:candidates.map(x => current(x.control)).slice(0,6)
              });
            })()
