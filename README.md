# karakuri-tile-location-plugin

[karakuri](https://github.com/KarakuriAgent/karakuri) で Tile の位置を扱う外部プラグインです（[#38](https://github.com/KarakuriAgent/karakuri/issues/38)）。これまで別に動かしていた tile-api の中身を取り込んだもので、ほかに常駐させるものはありません。

- Tile の位置を定期的に読んで記録し、登録地（自宅など）への出入りを見つけます
- 着いた・出たときに、選んだ Bot を外部イベントとして起こします（webhook は使いません）
- Bot が現在地・移動の記録・軌跡を道具で調べられます
- サイドバーの「位置」ページで、現在地・その日の軌跡・出来事を地図で見られます

## 入れ方

1. 設定の「プラグイン」で、Git URL に `https://github.com/KarakuriAgent/karakuri-tile-location-plugin.git` を入れて導入します
2. このプラグインの「プラグイン設定」で、Tile のメールアドレスとパスワードを入れます（パスワードは暗号化して保管します）
3. 設定の「Tile 位置情報」タブで、次を設定します
   - **Tile**：本人のスマホなどに別名（例: `me`）を付け、「既定」と「見張る」をオンにします
   - **登録地**：自宅などの緯度経度と半径。「今の位置を入れる」も使えます
   - **Bot への知らせ**：知らせる Bot、知らせない時間帯、毎回添える指示
4. Bot の編集画面で、使う道具（`tile_*`）を選びます

tile-api を使っていた場合は、設定タブの「tile-api から取り込む」で、移動の記録・測位点・登録地・設定・別名・端末 ID をまとめて移せます。取り込んだら、tile-api の LaunchAgent（`local.tile-api`）は止めてかまいません。

## 道具

| 道具 | 内容 | 既定 |
|---|---|---|
| `tile_list` | すべての Tile と最後の位置 | 許可 |
| `tile_location` | 現在地と、登録地の中にいるか | 許可 |
| `tile_history` | 着いた・出た・大きく動いた記録（日付・期間・種類で絞る） | 許可 |
| `tile_track` | 測位点の軌跡（どこに寄ったか） | 許可 |
| `tile_places` | 登録地・知らせの設定・別名 | 許可 |
| `tile_put_place` / `tile_delete_place` | 登録地の追加・変更・削除 | 承認 |
| `tile_update_settings` | 知らせの設定の変更（知らせる Bot は変えられません） | 承認 |

## 知らせの決まり

- 登録地の半径に入ったら「着いた」、半径＋余白（既定 150 m）を出たら「出た」です
- 登録地の外で 500 m 以上動いたら「移動」を記録します。知らせるのは設定でオンにしたときだけです
- 誤差が大きい位置（既定 1000 m 超）では判定しません。測位点は記録します
- Bot への本文は外からの知らせとして届き、ユーザーの発言としては扱われません。同じ出来事は二度届きません

## 気をつけること

- 位置を読むのは karakuri が動いている間だけです
- Tile の API は非公式です（[pytile](https://github.com/bachya/pytile) と同じやりとり）。仕様が変わると動かなくなることがあります
- 時刻は日本時間で扱います
- 地図の画像は OpenStreetMap から取得し、プラグインのデータフォルダに 30 日ためます

## 開発

```sh
npm install
npm run typecheck
npm test
```

karakuri のリポジトリが隣（`../karakuri`）にある前提です。
