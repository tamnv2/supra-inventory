// Source-pinned DOM expression: BuildReadinessScript at v195 48c5ccfe8f8c10787eb9ff2961cfb265bb18ee6c.
(() => {
              const norm = v => {
                const raw = String(v || '');
                const unicode = raw.normalize ? raw.normalize('NFC') : raw;
                return unicode.replace(/[\u200B-\u200D\uFEFF]/g,' ').replace(/\s+/g,' ').trim();
              };
              const fold = v => norm(v).toLowerCase();
              const txt = e => norm((e && (e.innerText || e.value || e.textContent)) || '');
              const names = e => !e ? [] : [
                e.innerText, e.value, e.textContent,
                e.getAttribute && e.getAttribute('aria-label'),
                e.getAttribute && e.getAttribute('title')
              ].map(norm).filter(Boolean);
              const decorationOnly = value => {
                let extra = fold(value);
                extra = extra.replace(/\b(search|magnify|magnifying|glass|find|icon)\b/g,' ');
                extra = extra.replace(/[^a-z0-9à-ỹ]+/g,'');
                return extra.length === 0;
              };
              const labelKind = (e, target) => {
                const wanted = fold(target);
                let decorated = false;
                for (const value of names(e)) {
                  const current = fold(value);
                  if (current === wanted) return 2;
                  const at = current.indexOf(wanted);
                  if (at < 0 || current.indexOf(wanted, at + wanted.length) >= 0) continue;
                  const extra = current.slice(0, at) + ' ' + current.slice(at + wanted.length);
                  if (decorationOnly(extra)) decorated = true;
                }
                return decorated ? 1 : 0;
              };
              const named = (e, target) => labelKind(e, target) > 0;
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
              const semanticSelector = 'button,input[type=button],input[type=submit],a,[role=button]';
              const semantic = d => [...d.querySelectorAll(semanticSelector)];
              const controls = docs.flatMap(semantic);
              const searchSemantic = controls.filter(e => visible(e) && named(e, 'Tìm kiếm'));
              const searchLeaf = docs.flatMap(d => [...d.querySelectorAll('body *')]).filter(e =>
                visible(e) && named(e, 'Tìm kiếm') &&
                ![...e.children].some(child => visible(child) && named(child, 'Tìm kiếm')));
              const searchSet = new Set(searchSemantic);
              for (const leaf of searchLeaf) searchSet.add(leaf.closest(semanticSelector) || leaf);
              const search = [...searchSet].filter(visible);
              const searchExact = search.filter(e => labelKind(e, 'Tìm kiếm') === 2);
              const searchDecorated = search.filter(e => labelKind(e, 'Tìm kiếm') === 1);
              const confirm = controls.filter(e => names(e).some(v => fold(v) === fold('Xác nhận lấy lại hàng')));
              const confirmVisible = confirm.filter(visible);
              const tableSurfaces = docs.flatMap(d => [...d.querySelectorAll('table,[role=grid],[role=table]')]).filter(visible);
              const rowSurfaces = docs.flatMap(d => [...d.querySelectorAll('tr,[role=row]')]).filter(visible);
              const picklistCodes = [...new Set(rowSurfaces.flatMap(row =>
                ((((row.innerText || row.textContent) || '').toUpperCase().match(/\bPL[0-9]+\b/g) || []))))];
              const loginMarker = docs.flatMap(d => [...d.querySelectorAll('body *')]).some(e =>
                visible(e) && fold(txt(e)) === fold('Lưu thông tin đăng nhập'));
              const pageLoaded = document.readyState === 'complete';
              const navigationEntries = (performance && performance.getEntriesByType)
                ? performance.getEntriesByType('navigation') : [];
              const navigationType = navigationEntries && navigationEntries.length
                ? String(navigationEntries[navigationEntries.length - 1].type || '') : '';
              const pathOk = location.hostname === 'wms-supra.winmart.vn' && location.pathname.indexOf('/sft3/app/saleorder/auto-pickpack-confirm') >= 0;
              const tableOk = tableSurfaces.length > 0 || rowSurfaces.length > 0;
              const domReady = pathOk && tableOk && search.length === 1 && confirm.length === 1;
              // D161 v110: an explicit WMS no-results surface is hydrated data,
              // not an unavailable Confirm session. This lets Agent activate before
              // the first PickList of a shift; a later PDA request still runs the
              // normal Search/recovery path. A blank/unhydrated shell without this
              // explicit marker remains fail-closed.
              const explicitEmpty = docs.flatMap(d => [...d.querySelectorAll('body *')]).some(e =>
                visible(e) && fold(txt(e)) === fold('Không tìm thấy kết quả phù hợp'));
              const dataHydrated = domReady && (picklistCodes.length > 0 || explicitEmpty);
              const ready = domReady && dataHydrated;
              let state = 'WRONG_PAGE';
              if (loginMarker) state = 'LOGIN_REQUIRED';
              else if (pathOk && domReady && !dataHydrated) state = 'CONFIRM_DATA_EMPTY';
              else if (pathOk && !domReady) state = (search.length > 0 || confirm.length > 0 || tableOk) ? 'CONFIRM_DOM_PARTIAL' : 'LOGIN_OR_DOM_NOT_READY';
              if (ready) state = explicitEmpty && picklistCodes.length === 0 ? 'READY_EMPTY' : 'READY';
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
              let diagnosticPage = {rowCount:rowSurfaces.length,picklistCodeCount:picklistCodes.length};
              if (typeof __SUPRA_DIAG_PAGE__ !== 'undefined' && __SUPRA_DIAG_PAGE__ && pathOk && !loginMarker) {
                try {
                  const dialogs = docs.flatMap(d => [...d.querySelectorAll('[role=dialog],.modal-dialog,.modal-content,.mat-dialog-container,.mat-mdc-dialog-container,.ant-modal,.swal2-popup')]).filter(visible);
                  const full = diagnosticPageState(rowSurfaces,new Set(picklistCodes),dialogs);
                  if (full) diagnosticPage = full;
                  // Exact v195 label/ancestor/allowlist, never return raw control text.
                  const labels = docs.flatMap(d => [...d.querySelectorAll('body *')]).filter(e => visible(e) && norm(e.innerText || e.textContent)==='Số dòng mỗi trang');
                  for (const label of labels) {
                    let host=label.parentElement;
                    for(let depth=0;host && depth<8;depth++,host=host.parentElement){
                      const controls=[...host.querySelectorAll('select,[role=combobox],mat-select,.mat-select-trigger,.mat-mdc-select-trigger')].filter(visible);
                      for(const control of controls){
                        const match=norm(control.value || control.innerText || control.textContent).match(/(?:^|\s)(5|7|10|25|50|100)(?:\s|$)/);
                        if(match){diagnosticPage.pageSize=Number(match[1]);break;}
                      }
                      if(diagnosticPage.pageSize!==undefined)break;
                    }
                    if(diagnosticPage.pageSize!==undefined)break;
                  }
                } catch (_) {}
              }
              return JSON.stringify({
                diagnosticPage,
                ready,
                domReady,
                dataHydrated,
                picklistCodeCount: picklistCodes.length,
                state,
                pageLoaded,
                loginMarker,
                navigationType,
                url: location.origin + location.pathname + location.hash,
                searchCount: search.length,
                searchExactCount: searchExact.length,
                searchDecoratedCount: searchDecorated.length,
                confirmCount: confirm.length,
                confirmVisibleCount: confirmVisible.length,
                tableCount: tableSurfaces.length || rowSurfaces.length,
                frameCount: Math.max(0, docs.length - 1),
                explicitEmpty
              });
            })()
