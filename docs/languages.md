# 언어 파일 (다국어) / Language files

EasyViewer의 화면 문구는 JSON 언어 파일에서 읽습니다. 앱에는 영어(`en`)와 한국어(`ko`)가 들어 있고, 누구나 언어 파일을 만들어 추가할 수 있습니다.

## 파일을 읽는 곳

| 순서 | 위치 | 설명 |
|---|---|---|
| 1 | 앱 내장 | `en`, `ko`. 항상 사용할 수 있습니다(웹·모바일 포함). |
| 2 | 앱 폴더의 `languages` | 실행 파일과 같은 폴더(포터블), 또는 앱 리소스 폴더(설치판·macOS). 배포용 `en.json`, `ko.json`. |
| 3 | 사용자 폴더의 `languages` | 앱 데이터 폴더 안. 다른 사람이 만든 언어 파일이나 업데이트한 파일을 넣는 곳입니다. |

- 같은 언어 코드(`meta.code`)의 파일이 여러 곳에 있으면 **뒤의 것이 이깁니다**: 사용자 폴더 > 앱 폴더 > 내장.
- 사용자 폴더 위치
  - Windows: `%APPDATA%\com.edith.easyviewer\languages`
  - macOS: `~/Library/Application Support/com.edith.easyviewer/languages`
  - Linux: `~/.local/share/com.edith.easyviewer/languages`
  - 서재 화면의 🌐 **언어** 버튼 → **사용자 언어 폴더 열기**로 바로 열 수 있습니다(데스크톱). 파일을 넣은 뒤 **언어 파일 다시 읽기**를 누르면 목록에 나타납니다.
- 파일은 `*.json`, 1개당 1MB 이하, 폴더마다 최대 64개까지 읽습니다. 읽을 수 없거나 `meta.code`가 없는 파일은 건너뜁니다.

## 언어 선택

- 기본값은 **자동(시스템 언어)**: 시스템 언어(예: `ko-KR` → `ko`)의 파일이 있으면 그 언어, 없으면 **영어(en)**.
- 언어 화면에서 직접 고를 수도 있습니다.
- 고른 언어 파일에 없는 문구(id)는 **영어로** 표시됩니다.

## 파일 형식

```json
{
  "meta": {
    "code": "ja",
    "name": "Japanese (日本語)",
    "author": "작성자 이름",
    "appVersion": "0.3.4"
  },
  "common.close": "閉じる",
  "library.toast.added": "{count}冊をライブラリに追加しました。"
}
```

- `meta.code`: 언어 코드(필수). `ko`, `en`, `ja`, `pt-BR`처럼 소문자 2~3자, 필요하면 `-지역`.
- `meta.name`: 언어 목록에 보이는 이름. `meta.author`: 작성자. `meta.appVersion`: 어떤 앱 버전을 기준으로 번역했는지.
- 나머지 키는 문구 id, 값은 번역 문구입니다. `{count}`, `{name}` 같은 자리 표시자는 그대로 두세요.
- 새 언어를 만들 때는 `en.json`을 복사해 `meta`를 고치고 문구를 번역하면 됩니다. 일부만 번역해도 나머지는 영어로 나옵니다.
- 문구는 글자 그대로 표시됩니다(HTML은 해석하지 않음).

## 개발자 참고

- 원본 파일: `src-tauri/languages/en.json`, `ko.json` (앱에 내장되고, 설치판·포터블에 `languages/`로 함께 배포)
- 코드: `src/i18n/index.ts` (`t(id, params)`, `errorText(err)`), 폴더 읽기: Rust `list_language_files`, 폴더 열기: `open_languages_dir`
- 앱 네이티브(Rust) 오류는 `CODE: 메시지` 형식이며, 한국어가 아닌 언어에서는 `errors.<CODE>` 문구로 바뀝니다.
- `tests/unit/i18n.spec.ts`가 en/ko의 id·자리 표시자가 같은지, 소스에서 쓰는 id가 모두 `en.json`에 있는지 검사합니다.
