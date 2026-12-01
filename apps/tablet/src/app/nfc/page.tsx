"use client";

import type { NfcTablet } from "@shearer/contracts";
import { useCallback, useEffect, useState } from "react";
import { AppShell } from "@/components/app-shell";
import { useNfc } from "@/components/nfc-provider";
import { NfcWorkbench } from "@/components/nfc-workbench";
import { editTagText, fetchNfcTablets, fetchNfcWrite, fetchTagDetail } from "@/lib/nfc";
import type { NfcSource } from "@/lib/nfc-source";

function TabletPicker({ onPick }: { onPick: (tabletId: string) => void }) {
  const [tablets, setTablets] = useState<NfcTablet[] | null>(null);

  useEffect(() => {
    fetchNfcTablets().then(setTablets, () => setTablets([]));
  }, []);

  if (tablets === null) {
    return null;
  }
  return (
    <section className="page active nfc-page">
      <div className="nfc-hero">
        <div className="nfc-hero-title">{tablets.length > 0 ? "这是哪台平板" : "还没有登记平板"}</div>
        <div className="nfc-tablets nfc-hero-tablets">
          {tablets.map((item) => (
            <button
              className="nfc-tablet"
              key={item.tabletId}
              onClick={() => onPick(item.tabletId)}
              type="button"
            >
              {item.tabletId}
            </button>
          ))}
        </div>
      </div>
    </section>
  );
}

export default function NfcPage() {
  const { lastTagUid, setTabletId, tablet, tabletId, write } = useNfc();

  const edit = useCallback(
    async (uid: string, base: string, text: string) =>
      (await editTagText(tabletId ?? "", uid, base, text)).commandId,
    [tabletId],
  );

  const source: NfcSource = {
    ready: tablet?.online === true && tablet.reader === "ready",
    notReadyText: tablet?.online ? "读卡器异常" : "平板离线",
    presentUid: tablet?.tag?.uid ?? null,
    lastTagUid,
    version: tablet,
    write,
    fetchDetail: fetchTagDetail,
    edit,
    fetchWrite: fetchNfcWrite,
  };

  return (
    <AppShell title="NFC 标签">
      {tabletId ? <NfcWorkbench source={source} /> : <TabletPicker onPick={setTabletId} />}
    </AppShell>
  );
}
