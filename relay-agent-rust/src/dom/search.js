// Source-pinned DOM expression: BuildClickButtonScript at v195 48c5ccfe8f8c10787eb9ff2961cfb265bb18ee6c.
(() => {
              const target = 'Tìm kiếm';
              const norm = v => {
                const raw = String(v || '');
                const unicode = raw.normalize ? raw.normalize('NFC') : raw;
                return unicode.replace(/[\u200B-\u200D\uFEFF]/g,' ').replace(/\s+/g,' ').trim();
              };
              const fold = v => norm(v).toLowerCase();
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
              const named = (e, value) => names(e).some(candidate => {
                const wanted = fold(value);
                const current = fold(candidate);
                if (current === wanted) return true;
                const at = current.indexOf(wanted);
                if (at < 0 || current.indexOf(wanted, at + wanted.length) >= 0) return false;
                const extra = current.slice(0, at) + ' ' + current.slice(at + wanted.length);
                return decorationOnly(extra);
              });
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
              const semantic = docs.flatMap(d => [...d.querySelectorAll(semanticSelector)])
                .filter(e => visible(e) && named(e, target));
              const leaf = docs.flatMap(d => [...d.querySelectorAll('body *')]).filter(e =>
                visible(e) && named(e, target) &&
                ![...e.children].some(child => visible(child) && named(child, target)));
              const targets = new Set(semantic);
              for (const e of leaf) targets.add(e.closest(semanticSelector) || e);
              const buttons = [...targets].filter(e =>
                visible(e) && !e.disabled && e.getAttribute('aria-disabled') !== 'true');
              if (buttons.length === 1) buttons[0].click();
              return JSON.stringify({count: buttons.length, clicked: buttons.length === 1});
            })()
