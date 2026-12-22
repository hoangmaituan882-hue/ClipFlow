// 按需加载的 Radix Dialog 宿主：仅在首次调用 confirmDialog / promptDialog 时拉取 Radix Dialog 与 BudouX。

import * as RadixDialog from '@radix-ui/react-dialog';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useRecedeBackdrop } from '@/lib/motion';
import { renderChineseBreaks, zhHeadingProps } from '@/lib/typography';

import { Button, TextField } from './controls';
import { useDialogStore, type DialogRequest } from './host';

export function DialogHostImpl() {
  const { t } = useTranslation();
  const request = useDialogStore((s) => s.request);
  const [text, setText] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const lastReqRef = useRef<DialogRequest | null>(null);
  if (request) lastReqRef.current = request;
  const shown = request ?? lastReqRef.current;

  useRecedeBackdrop(!!request);

  useEffect(() => {
    if (request?.kind === 'prompt') setText(request.initial ?? '');
  }, [request]);

  const close = (value: string | boolean | null) => {
    request?.resolve(value);
    useDialogStore.setState({ request: null });
  };

  return (
    <RadixDialog.Root open={!!request} onOpenChange={(open) => !open && close(null)}>
      <RadixDialog.Portal>
        <RadixDialog.Overlay className="cn-dialog-overlay" />
        <RadixDialog.Content
          className="cn-dialog"
          onOpenAutoFocus={(e) => {
            if (request?.kind === 'prompt') {
              e.preventDefault();
              setTimeout(() => inputRef.current?.select(), 0);
            }
          }}
        >
          <div className="cn-dialog__inner">
            <RadixDialog.Title className="cn-dialog__title" {...zhHeadingProps(shown?.title)}>
              {renderChineseBreaks(shown?.title)}
            </RadixDialog.Title>
            {shown?.body && <RadixDialog.Description className="cn-dialog__body">{shown.body}</RadixDialog.Description>}
            {shown?.kind === 'prompt' && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  close(text);
                }}
                style={{ marginBottom: 'var(--cn-space-5)' }}
              >
                <TextField ref={inputRef} value={text} placeholder={shown.placeholder} onChange={(e) => setText(e.target.value)} />
              </form>
            )}
            <div className="cn-dialog__actions">
              <Button onClick={() => close(null)}>{t('common.cancel')}</Button>
              <Button
                variant={shown?.danger ? 'danger' : 'primary'}
                onClick={() => close(shown?.kind === 'prompt' ? text : true)}
              >
                {shown?.confirmLabel ?? t('common.ok')}
              </Button>
            </div>
          </div>
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}
