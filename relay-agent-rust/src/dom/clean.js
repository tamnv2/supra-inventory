// Source-pinned DOM expression: BuildD160CleanUiScript at v195 48c5ccfe8f8c10787eb9ff2961cfb265bb18ee6c.
(() => {
              const visible = e => !!e && !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length);
              const dialogs = [...document.querySelectorAll('[role=dialog],.modal-dialog,.modal-content,.mat-dialog-container,.mat-mdc-dialog-container,.ant-modal,.swal2-popup')].filter(visible);
              const pathOk = location.hostname === 'wms-supra.winmart.vn' && location.pathname.indexOf('/sft3/app/saleorder/auto-pickpack-confirm') >= 0;
              return JSON.stringify({clean:pathOk && dialogs.length === 0});
            })()
