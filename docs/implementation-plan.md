# 現況與待辦

本頁只寫現在的狀態與還沒做的事。過程、驗收證據與每個決定的理由在[自建重構計畫](plans/2026-11-15-self-hosted-rebuild.md)；更早的 Vercel／D1 系統與 Python 系統只留在 git 歷史與[舊遷移計畫](plans/2026-10-23-nextjs-vercel-migration.md)（只當紀錄）。

## 現況（2026-12-27）

- 正式系統是自建 VM 上的 `web/` 加 Postgres（Docker Compose），只經 Tailscale 可達；每日執行由 systemd timer 在台灣時間 09:00、11:00 啟動。架構見[設計](design.md)，部署與操作見[操作手冊](operations.md)。
- 2026-11-17 切換（計畫步驟 10）；舊的 Vercel 專案、D1 資料庫與 GitHub 的 D1 secrets 已在 2026-11-18 退役（退役紀錄，見計畫步驟 10）。
- 2026-11-20 的每日執行 34／34 個來源 `ok`。逐來源狀態見 `GET /api/sources` 與[平台接通主表](platform-connectivity.md)。
- 2026-12-27 移除自己的網頁，畫面改由同一台 VM 上另一個專案的網站經 JSON API 顯示：清單、詳情與收藏／略過、來源狀態（含信件 dead-letter 的重讀與略過）、篩選設定。功能範圍見[功能說明](features.md)。
- 沒有任何系統寄信（舊計畫 D22）。

## 未完成工作

自建重構計畫已完成（2026-11-20）。

[機會類型計畫](plans/2026-11-20-opportunity-types.md)（競賽、黑客松、任務獎金）已完成（2026-12-24，VM 跑 `c5c7ec8`，回滾目標 `29f610c`）：競賽有自己的清單，來自 13 個來源。Unstop 由外部主機抓取後送入（[操作手冊](operations.md)）。

## 延後、有觸發條件才做的項目

- 每日摘要與寄信：Will 要求時才做（舊計畫 D22）。
- 跨來源去重：Will 在頁面上看到同一職缺跨來源重複、提出要合併時（計畫 D28；原條件依賴新系統沒有的量測）。
- 備份與還原：計畫範圍列為不做（計畫決定「D1 備份」，Will 2026-11-15）。
- 機會類型計畫「範圍」一節的延後項（空投、MLH、AI CUP、Hugging Face 競賽、只列名的平台、各類型自己的設定等）：觸發條件寫在該節。
- 自建重構計畫「範圍」一節的延後平台（Glassdoor、Turing、Remote.co 等）與付費代理：觸發條件寫在該節。

來源每站的限制與下一關卡只更新[平台接通主表](platform-connectivity.md)，不在這裡重複。
