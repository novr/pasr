# AGENTS.md

コード変更時に壊してはいけない**境界と非自明な why**。手順は `README.md`、設定名の正本は `wrangler.jsonc` / `.dev.vars.example` / `slack-app-manifest.json.template`。

## 責務

- **AGENTS**: 意図と境界（コードだけでは誤実装しやすいもの）
- **README**: 初回セットアップと deploy の最短手順

## 時刻・失敗

- 判定は常に JST。失敗はレコード単位で隔離し全体は継続
- `scheduled` の CH/DM 通知・Status 同期・終了 absence 削除は JST 平日かつ非祝日のみ。`coverage.to` 超過（`data_stale`）も同様に skip。ops レポートは土日祝・data_stale でも投稿。週末・祝日の強制実行フラグは導入しない

## データ補完しない（why: レコードが届け先の意図の正本）

- daily の `notify_users` / `notify_channels` は absence の値のみ。`member_master` で補完しない
- `channel_notify_settings` は CH の 0件時通知上書きのみ。absence は触らない
- `/pasr calendar` は選んだ CH の `notify_channels` 一致、または選んだユーザグループのメンバー全員の不在（通知先問わず）（非 admin 可）。ユーザグループは `external_select`。候補は `block_suggestion`（Options Load URL = interactivity URL）で全件から絞り最大 100 件。一覧は KV に短時間キャッシュ。D1 に残る予定分のみ。`from` は今日 JST 以降。表示は日付見出し + 期間中の各日に展開（レコード数と表示行数は一致しない場合あり）。結果は Bot DM にスレッド投稿（本人のみ・ページングなし）。再実行のたびに新スレッド

## データ・migration

- D1 正本: `absences`, `member_master`, `channel_notify_settings`（`0002`）, `slack_user_oauth`（`0003`）
- `0002` 未適用: daily CH/DM は継続。`/pasr channel-config` / `/pasr-admin channel-config` のみ失敗
- `0003` 未適用: OAuth UI・Status 同期をスキップ。CH/DM は継続
- `0004` 未適用: Status ユーザー設定の保存・参照をスキップ（org Variable のみ）。CH/DM は継続
- `0005` 未適用: 時刻の保存をスキップ（両方空の終日として継続）。時刻つきの登録・編集だけ失敗。CH/DM は継続
- `start_time` / `end_time` は JST `HH:MM` の任意。両方空は終日。補完した 00:00 / 日の終わりは保存も表示もしない。同じ日の前後判定だけ、空の開始は 00:00、空の終了は日の終わりとして見る。日次・calendar は開始日に開始時刻、終了日に終了時刻だけ。間の日は時刻なし。その日を日次に出すかは日付のまま。Status は日付単位のまま。mention は時刻を構造化しない

## 登録通知（`src/domain/absence-registration.ts`）

- `none` でも daily 用に CH または Notify Users を 1 件以上必須
- **当日**かつ JST 9:00 以降の登録: `resolvedMode = both`（届け先のある側だけ送る）
- 当日 9:00 前 + `none` 以外: daily と即時の**両方**届きうる（意図的）
- 編集保存時は登録通知を再送しない

## 日次・ops・Status

- 空日の「予定なし」: 当日の CH 向け・DM 向け不在がどちらも 0 件のときだけ。配信先は `SLACK_PASR_NOTICE_CH`（`PASR_NOTIFY_EMPTY_DEFAULT` / CH 上書き）と `channel_notify_settings` 明示 on。absence の `notify_channels` からは広げない（個人CH拡散防止）。org default on でも notice 外は配信しない
- CH 0件時 off にしても過去の「予定なし」投稿は削除・更新しない（Phase 1）
- 当日 CH 向け不在がある日は、予定のある CH にだけ投稿（他 CH へ「予定なし」は出さない）。DM のみの日も CH へ「予定なし」は出さない
- ops レポートは `trigger === "scheduled"` のみ（土日含む）。`sent` は CH+DM 合計。内訳は `sent_channels` / `sent_dms`。`todayAbsenceCount` は inactive 除外後の当日分（DM-only 含む）

- Status 同期: scheduled daily の JST 平日。ユーザー操作（登録・編集・削除・`member_master` settings 保存）による当日 Status の即時 set / re-resolve / clear を許可（当日が absence 範囲内なら土日祝も可。settings 保存は当日 absence がある場合のみ re-resolve）。失敗はレコード単位で隔離し登録・保存成功は阻害しない
- Status 文言・絵文字の優先順位: absence `note` > `member_master.status_default_text` / `status_emoji` > org Variable（`PASR_STATUS_DEFAULT_TEXT` / `PASR_STATUS_EMOJI`）。ユーザー設定は Status 同期専用（daily 通知には使わない）
- `end_date < today` の absence は平日 scheduled daily 後に D1 DELETE（証票用途なし）

## Slack

- 署名は `request.text()` の生ボディ。`event_id` / `trigger_id` は KV 300 秒 dedupe
- `view_submission` は D1 書き込みまで同期 ACK。登録通知・一覧再描画・mention confirm は `waitUntil`
- `/pasr`: 一覧は Queue 非同期。Modal 起動（`settings` / `register` / `update`）は即時 ACK 後 `waitUntil`（`trigger_id` 期限）。`channel-config` は非 admin 可・即時 ACK 後 `waitUntil`（ephemeral、`trigger_id` 不使用。引数なし=現状、`empty`=上書き、`list`=一覧）
- `/pasr-admin`: allowlist 外は ACK のみで実処理なし。`users` / `absences` / `channel-config` は queue 不可（`waitUntil` + ephemeral）。`channel-config` は `/pasr` と同処理（互換）
- `blocks` 付き ephemeral は **section（本文）+ actions**。actions のみは本文が空に見える
- `app_mention`: チャンネル直下のみ。AI は提案のみ、確定は確認 UI 必須。通知先は master 既定（AI 対象外）。confirm commit の `channelId` は interaction と payload の両方を照合し、commit には interaction 側を使用
- high 信頼度 infer で日付完結時は AI スキップ。ただし `startDate`/`endDate` が `todayJst` より前ならスキップしない
- Bot DM: 本文付きメンションと同フロー。応答は ephemeral 不可（会話に残る）
- App Home: 削除・編集・設定保存成功時に refresh。登録成功後は refresh しない
- Status OAuth: User Token は D1 暗号化。ログ・レスポンスに出さない。鍵変更後は全員再連携

## app_mention 日付（コードに散らばりやすい）

- 年省略 `M/D` は未来日優先（過去なら翌年）。`M/D〜M/D` の年跨ぎは終了側を翌年へ補完。ISO `YYYY-MM-DD` は繰り上げなし
- 週境界は日曜〜土曜。`今週`+曜日が過去なら翌週同日。`来週は`（曜日なし）は翌週日曜〜土曜
- ケース詳細: `src/domain/mention/mention-ai-cases.ts`

## User Group（任意）

- `resolveMasterContext` で**初回** master 作成時に追加。さらに `scheduled` の平日 daily で `member_master` の active ユーザーを不足分マージ同期（失敗は隔離し daily 全体は継続）

## セキュリティ・実装

- Secret は Cloudflare のみ。`/run` は Bearer（timing-safe）
- 実行ログに `run_id`, `processed`, `sent`, `sent_channels`, `sent_dms`, `skipped`, `deleted`, `errors` 必須
- request スコープのグローバル保持と未管理 Promise 禁止
- binding / `Env` 変更時は `npm run types`（`worker-configuration.d.ts` 手書き禁止）

## テスト

- 実装完了・PR 前・deploy 前: `npm run check && npm test`
- domain / queue / dedupe / db 変更時は `npm test`。npm scripts 変更時は README も更新
- mention AI 結合は `PASR_RUN_INTEGRATION=1` 時のみ `npm run test:integration`（CI 外）。Queue retry は一時障害のみ
