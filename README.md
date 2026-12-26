# 英会話

iPhone向けの英会話練習アプリ（GitHub Pages＋Supabase）。

- **会話**：場面（学会・医師への製品説明・ホテルなど）を選んで、AIと音声で会話。終わったら添削と覚えたい表現
- **聞き取り（ディクテーション）**：AIが作った英文・貼りつけた英文・フレーズ帳を聞いて書き取り、単語ごとに採点
- **シャドーイング**：リピート／シャドーイングの2種類。自分の声を聞き取って、お手本と単語ごとに比べる
- **発音チェック**：英文を読み上げると、単語ごとに発音を100点満点で採点。ずれて聞こえた単語・文字を赤く、単語を押すとお手本と自分の声（その単語だけ）を聞き比べられる。お題は1文の入力・AI教材・貼りつけ・フレーズ帳・苦手な単語から。結果は記録（`ek_sessions` の mode=pronunciation）に自動で残る
- **フレーズ帳**：間隔をあけて復習（覚えた／まだ）
- **記録**：連続日数・12週間のカレンダー・過去の添削

## しくみ

- 画面：`index.html` だけ（GitHub Pages）
- データ：Supabase「quruquruyuki's Project」の `ek_sessions`（練習の記録）と `ek_phrases`（フレーズ帳）。本人の行だけ読めるように RLS 設定済み
- AI：Edge Function `eikaiwa`（`supabase/functions/eikaiwa/index.ts`）
  - 聞き取り：OpenAI（`transcribe_model`）
  - 会話の相手：Claude（`chat_model`、速さ重視）
  - 添削・教材づくり：Claude（`review_model`）
  - 発音の採点（`pron`）：お題を教えずに OpenAI で聞き取り（`pron_model`、なければ `transcribe_model`）、確かさ（logprobs）を単語ごとの点数に。単語の位置は `whisper-1`（`pron_timing_model`）、点の低い語の日本語のコツは Claude（`pron_tip_model`、なければ `chat_model`）。1文（5秒）で約0.2円。音素を直接測るものではなく「英語の聞き取りAIに、言いたい語として確かに聞こえたか」を測る
  - 読み上げ：OpenAI（`tts_model` / `tts_voice`）。失敗したときは端末の声
- モデルは共通設定 `app_settings` の `eikaiwa` で切り替え
- 使うシークレット：`ALLOWED_EMAIL`、`OPENAI_API_KEY`、`ANTHROPIC_API_KEY`、`SUPABASE_ANON_KEY`（ほかのアプリと共通）

## 動き
全アプリ共通の動き（https://quruquruyuki.github.io/motion/）を読み込んでいます。ボタンの押し心地、読み込み中の文字、一覧の出方などが自動でつきます。止めたいときは `<html data-motion="off">`。
