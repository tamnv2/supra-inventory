// Source-pinned DOM expression: BuildD160BulkMutationScript at v195 48c5ccfe8f8c10787eb9ff2961cfb265bb18ee6c.
(async () => {
              const targets = new Set([__SUPRA_CODES_JSON__]);
              const token = '__SUPRA_TOKEN__';
              const norm = v => String(v || '').replace(/[\u200B-\u200D\uFEFF]/g,' ').replace(/\s+/g,' ').trim();
              const fold = v => norm(v).toLowerCase();
              const txt = e => norm((e && (e.innerText || e.value || e.textContent)) || '');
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
              const pathOk = location.hostname === 'wms-supra.winmart.vn' && location.pathname.indexOf('/sft3/app/saleorder/auto-pickpack-confirm') >= 0;
              if (!pathOk) return JSON.stringify({result:'PAGE_NOT_READY', finalClicked:false});

              const dialogSelector = '[role=dialog],.modal-dialog,.modal-content,.mat-dialog-container,.mat-mdc-dialog-container,.ant-modal,.swal2-popup';
              const preDialogs = docs.flatMap(d => [...d.querySelectorAll(dialogSelector)]).filter(visible);
              const rows = docs.flatMap(d => [...d.querySelectorAll('tr,[role=row]')]).filter(visible);
              const diagnosticPageState = (rows, codes, dialogs) => {
                try {
                  const boxes = docs.flatMap(d => [...d.querySelectorAll('input[type=checkbox],[role=checkbox]')]).filter(visible);
                  const surfaces = selector => docs.flatMap(d => [...d.querySelectorAll(selector)]).filter(visible).length;
                  return {rowCount:rows.length,picklistCodeCount:codes.size,checkboxCount:boxes.length,
                    disabledCheckboxCount:boxes.filter(e=>e.disabled || e.getAttribute('aria-disabled')==='true').length,
                    dialogCount:dialogs.length,successSurfaceCount:surfaces('.toast-success,.alert-success,.swal2-success,[role=alert]'),
                    errorSurfaceCount:surfaces('.toast-error,.alert-danger,.alert-error,.swal2-error,[role=alert]')};
                } catch (_) { return null; }
              };
              let diagnosticPage = {rowCount:rows.length,dialogCount:preDialogs.length};
              try {
                const codes = new Set();
                for (const row of rows) for(const code of ((row.innerText || row.textContent || '').toUpperCase().match(/\bPL[0-9]+\b/g)||[])) codes.add(code);
                diagnosticPage = diagnosticPageState(rows,codes,preDialogs) || diagnosticPage;
              } catch (_) {}
              if (preDialogs.length > 0) return JSON.stringify({result:'DIRTY_DIALOG_PRECLICK', count:preDialogs.length, finalClicked:false, diagnosticPage});
              const diagnosticTargets = (rows, targets) => {
                const result = [];
                for (const code of targets) {
                  if (result.length >= 15) break;
                  const matches = rows.filter(row => ((row.innerText || row.textContent || '').toUpperCase().match(/\bPL[0-9]+\b/g) || []).includes(code));
                  let checkboxes=0, enabled=0, checked=0, confirmedMarker=0, markerBeforeCheckbox=0;
                  for (const row of matches) {
                    const boxes=[...row.querySelectorAll('input[type=checkbox],[role=checkbox]')].filter(visible);
                    checkboxes+=boxes.length;
                    enabled+=boxes.filter(e=>!e.disabled && e.getAttribute('aria-disabled')!=='true').length;
                    checked+=boxes.filter(e=>e.checked || e.getAttribute('aria-checked')==='true').length;
                    const leaves=[...row.querySelectorAll('*')].filter(e=>visible(e) && norm(e.innerText || e.textContent)==='Xác nhận lấy lại hàng' &&
                      !e.matches('button,a,[role=button],input[type=button],input[type=submit]') &&
                      ![...e.children].some(child=>visible(child) && norm(child.innerText || child.textContent)==='Xác nhận lấy lại hàng'));
                    confirmedMarker+=leaves.length;
                    if (boxes.length) markerBeforeCheckbox+=leaves.filter(e=>!!(e.compareDocumentPosition(boxes[0]) & Node.DOCUMENT_POSITION_FOLLOWING)).length;
                  }
                  result.push({matches:matches.length,checkboxes,enabled,checked,confirmedMarker,markerBeforeCheckbox});
                }
                return result;
              };
              let diagnostic = null;
              try { diagnostic = diagnosticTargets(rows, targets); } catch (_) {}
              const resultWithDiagnostic = value => JSON.stringify({...value,diagnosticTargets:diagnostic,diagnosticPage});
              const rowsFor = code => rows.filter(row => {
                const found = [...new Set((((row.innerText || row.textContent) || '').toUpperCase().match(/\bPL[0-9]+\b/g) || []))];
                return found.includes(code);
              });
              const selected = [];
              for (const code of targets) {
                const matches = rowsFor(code);
                if (matches.length === 0) return resultWithDiagnostic({result:'ROW_NOT_FOUND', code:code, finalClicked:false});
                if (matches.length !== 1) return resultWithDiagnostic({result:'ROW_AMBIGUOUS', code:code, count:matches.length, finalClicked:false});
                const row = matches[0];
                const native = [...row.querySelectorAll('input[type=checkbox]')].filter(e => visible(e) && !e.disabled);
                const roles = native.length ? [] : [...row.querySelectorAll('[role=checkbox]')].filter(e =>
                  visible(e) && e.getAttribute('aria-disabled') !== 'true');
                const boxes = native.length ? native : roles;
                if (boxes.length !== 1) return resultWithDiagnostic({result:'CHECKBOX_NOT_UNIQUE', code:code, count:boxes.length, finalClicked:false});
                const box = boxes[0];
                const checked = () => native.length ? !!box.checked : box.getAttribute('aria-checked') === 'true';
                if (checked()) return resultWithDiagnostic({result:'TARGET_PRECHECKED', code:code, finalClicked:false});
                selected.push({code:code,row:row,box:box,checked:checked});
              }

              const allChecked = docs.flatMap(d => [...d.querySelectorAll('input[type=checkbox]:checked,[role=checkbox][aria-checked=true]')]).filter(visible);
              for (const box of allChecked) {
                const row = box.closest('tr,[role=row]');
                if (!row) continue;
                const rowCodes = [...new Set((((row.innerText || row.textContent) || '').toUpperCase().match(/\bPL[0-9]+\b/g) || []))];
                // Header/select-all/framework checkboxes do not represent a PickList row.
                // Only another checked data row with a real PL code is a foreign selection.
                if (rowCodes.length === 0) continue;
                if (!rowCodes.some(code => targets.has(code)))
                  return resultWithDiagnostic({result:'FOREIGN_SELECTION', finalClicked:false});
              }

              for (const item of selected) item.box.click();
              const checkboxDeadline = Date.now() + 1400;
              while (Date.now() < checkboxDeadline) {
                if (selected.every(item => item.checked())) break;
                await new Promise(r => setTimeout(r, 50));
              }
              if (!selected.every(item => item.checked()))
                return resultWithDiagnostic({result:'CHECKBOX_VERIFY_FAILED', finalClicked:false});

              for (const item of selected) {
                const current = rowsFor(item.code);
                if (current.length !== 1) return resultWithDiagnostic({result:'ROW_CHANGED', code:item.code, finalClicked:false});
              }

              const semantic = d => [...d.querySelectorAll('button,input[type=button],input[type=submit],a,[role=button]')];
              let confirmButtons = [];
              const confirmDeadline = Date.now() + 1400;
              do {
                confirmButtons = docs.flatMap(semantic).filter(e => visible(e) && txt(e) === 'Xác nhận lấy lại hàng');
                if (confirmButtons.length === 1 && !confirmButtons[0].disabled && confirmButtons[0].getAttribute('aria-disabled') !== 'true') break;
                await new Promise(r => setTimeout(r, 70));
              } while (Date.now() < confirmDeadline);
              if (confirmButtons.length !== 1) return resultWithDiagnostic({result:'CONFIRM_BUTTON_NOT_UNIQUE', count:confirmButtons.length, finalClicked:false});
              if (confirmButtons[0].disabled || confirmButtons[0].getAttribute('aria-disabled') === 'true')
                return resultWithDiagnostic({result:'CONFIRM_BUTTON_DISABLED', finalClicked:false});

              const terminalSelector = '.toast-success,.alert-success,.swal2-success,.toast-error,.alert-danger,.alert-error,.swal2-error,[role=alert]';
              for (const d of docs) for (const node of [...d.querySelectorAll(terminalSelector)].filter(visible)) {
                node.setAttribute('data-supra-d160-baseline', token);
                node.setAttribute('data-supra-d160-baseline-text', norm(node.innerText || node.textContent || ''));
              }

              confirmButtons[0].click();

              const dialogTitle = 'XÁC NHẬN LẤY LẠI HÀNG';
              const dialogBody = 'Bạn có chắc chắn cho phép lấy hàng lại không?';
              const dialogConfirmText = 'Xác nhận';
              const dialogCloseText = 'Đóng';
              const exact = (e, value) => fold(txt(e)) === fold(value);
              const semanticButtons = root => [...root.querySelectorAll('button,input[type=button],input[type=submit],a,[role=button]')].filter(visible);
              const exactVisibleDescendants = (root, value) => [root, ...root.querySelectorAll('*')].filter(e =>
                visible(e) && exact(e, value) && ![...e.children].some(child => visible(child) && exact(child, value)));
              const resolveDialog = () => {
                const candidates = new Set();
                for (const d of docs) {
                  for (const node of [...d.querySelectorAll(dialogSelector)].filter(visible)) candidates.add(node);
                  const titleLeaves = [...d.querySelectorAll('body *')].filter(e =>
                    visible(e) && exact(e, dialogTitle) && ![...e.children].some(child => visible(child) && exact(child, dialogTitle)));
                  for (const title of titleLeaves) {
                    let node = title.parentElement, depth = 0;
                    while (node && depth++ < 8) {
                      if (!visible(node)) { node = node.parentElement; continue; }
                      const bodyOk = exactVisibleDescendants(node, dialogBody).length === 1;
                      const actions = semanticButtons(node);
                      if (bodyOk &&
                          actions.filter(e => exact(e, dialogConfirmText)).length === 1 &&
                          actions.filter(e => exact(e, dialogCloseText)).length === 1) {
                        candidates.add(node); break;
                      }
                      node = node.parentElement;
                    }
                  }
                }
                let matches = [...candidates].filter(root =>
                  visible(root) &&
                  exactVisibleDescendants(root, dialogTitle).length === 1 &&
                  exactVisibleDescendants(root, dialogBody).length === 1);
                matches = matches.filter(root => !matches.some(other => other !== root && root.contains(other)));
                if (matches.length === 0) return {result:'WAIT'};
                if (matches.length !== 1) return {result:'CONFIRM_DIALOG_AMBIGUOUS', count:matches.length};
                const dialog = matches[0];
                if (exactVisibleDescendants(dialog, dialogTitle).length !== 1) return {result:'CONFIRM_DIALOG_TITLE_MISMATCH'};
                if (exactVisibleDescendants(dialog, dialogBody).length !== 1) return {result:'CONFIRM_DIALOG_BODY_MISMATCH'};
                const actions = semanticButtons(dialog);
                const yes = actions.filter(e => exact(e, dialogConfirmText));
                const close = actions.filter(e => exact(e, dialogCloseText));
                if (yes.length !== 1) return {result:'CONFIRM_DIALOG_BUTTON_NOT_UNIQUE', count:yes.length};
                if (close.length !== 1) return {result:'CONFIRM_DIALOG_CLOSE_NOT_UNIQUE', count:close.length};
                if (yes[0].disabled || yes[0].getAttribute('aria-disabled') === 'true') return {result:'CONFIRM_DIALOG_BUTTON_DISABLED'};
                return {result:'READY',button:yes[0]};
              };

              const dialogDeadline = Date.now() + 2200;
              let dialogState = {result:'WAIT'};
              do {
                dialogState = resolveDialog();
                if (dialogState.result !== 'WAIT') break;
                await new Promise(r => setTimeout(r, 70));
              } while (Date.now() < dialogDeadline);
              if (dialogState.result === 'WAIT') return resultWithDiagnostic({result:'CONFIRM_DIALOG_NOT_FOUND', finalClicked:false});
              if (dialogState.result !== 'READY') return resultWithDiagnostic({result:dialogState.result,count:dialogState.count || 0,finalClicked:false});

              let baselineTerminalCount = 0;
              for (const d of docs) for (const node of [...d.querySelectorAll(terminalSelector)].filter(visible)) {
                baselineTerminalCount++;
                node.setAttribute('data-supra-d160-baseline', token);
                node.setAttribute('data-supra-d160-baseline-text', norm(node.innerText || node.textContent || ''));
              }
              dialogState.button.click();
              return resultWithDiagnostic({
                result:'CLICKED',
                stage:'DIALOG_CONFIRMED',
                finalClicked:true,
                selectedCount:selected.length,
                baselineTerminalCount:baselineTerminalCount
              });
            })()
