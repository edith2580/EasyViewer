# WebDAV 기반 독서 정보 동기화 — 구현 계획서

> 대상 버전: v0.3.0 (예정) · 범위: 읽기 위치(목차/챕터 포함) · 책갈피 · 읽고 있는 책 정보의 기기 간 동기화

## 1. 목표

- 사용자가 **이미 가진 WebDAV 저장소**(Synology/NAS, Nextcloud, Koofr, InfiniCLOUD 등)를 동기화 백엔드로 사용한다. EasyViewer 개발자가 운영하는 서버나 유료 클라우드는 필요 없다.
- iOS · macOS · Android · Windows 어느 기기에서 읽던 책을 열어도 **마지막 위치(EPUB CFI / TXT 문자 오프셋)와 현재 목차(챕터) 제목**, 책갈피가 이어진다.
- 다른 기기에서 읽고 있지만 이 기기에는 없는 책도 **"다른 기기에서 읽는 중"** 목록으로 보여 준다. 나중에 같은 파일을 가져오면 그 위치에서 바로 이어 읽는다.
- 기존 HTTP 동기화 서버 방식(엔드포인트 + 로컬 허브)은 **삭제**한다. 서버 구현이 없어 쓸 수 없었고(서재의 동기화 버튼도 v0.1부터 숨겨져 있었음), 파일 이름 기반 ID·덮어쓰기·책갈피 부활 문제가 있었다. 수동 백업용 JSON 스냅샷 내보내기/가져오기는 유지한다.

## 2. 핵심 설계 결정

### 2.1 책 식별자: `syncKey` = 파일 전체의 SHA-256

현재 로컬 `bookId`(`book-<FNV>-<size>`)는 **파일 이름**과 앞 4KB로 만든다. 그래서 같은 파일이라도 기기마다 이름이 다르면 ID가 달라진다. 동기화 문서에서는 다음 키를 쓴다.

| 조건 | syncKey |
|---|---|
| `BookMeta.contentSha256` 있음 | `sha256:<64자리 hex>` |
| 없음 (구버전으로 가져온 책) | 동기화 직전에 저장된 원본을 한 번 읽어 SHA-256을 계산하고 `BookMeta`에 저장한다(백필). 원본을 읽을 수 없으면 `id:<bookId>`로 대체 |

내용이 같은 파일이면 이름, 경로, 플랫폼이 달라도 같은 키가 된다. 위치 값도 그대로 호환된다. EPUB CFI는 문서 구조 기준이고, TXT 오프셋은 디코딩된 본문의 문자 위치 기준이기 때문이다.

### 2.2 원격 저장 구조: **기기별 파일** (쓰기 충돌 없음)

```
<동기화용 WebDAV 서버 URL>/<동기화 폴더, 기본 /home/easyviewer>/
└── sync-v2/
    ├── devices/
    │   ├── dev-k3j9a1-lq2x8f.json   ← 각 기기는 "자기 파일"만 PUT
    │   ├── dev-8fh2c0-lq30aa.json
    │   └── …
    └── books/
        ├── <sha256>.txt              ← 책 파일 (내용 해시 이름, 기기 공용)
        └── <sha256>.epub
```

- `books/`의 파일 이름은 내용의 SHA-256이라서, 여러 기기가 같은 책을 올려도 같은 이름·같은 내용이 되어 충돌이 없다.

- 모든 기기가 파일 하나를 함께 고치는 방식이라면 ETag/`If-Match` 잠금이 필요하다. 그런데 이를 제대로 지원하지 않는 WebDAV 서버가 많다.
- 기기마다 **자기 파일만 쓰고, 다른 기기 파일은 읽기만** 하면 동시에 써도 서로 덮어쓸 일이 구조적으로 없다(lost update 없음).
- 비용은 기기 수만큼 GET이 늘어나는 것뿐이다. 그래서 PROPFIND로 받은 `getetag`/`getlastmodified`가 지난번과 같은 파일은 다시 받지 않고 로컬 캐시를 쓴다.

### 2.3 기기 문서 형식 (`DeviceSyncDocument`, schema v2)

```jsonc
{
  "schema": "easyviewer.device-sync",
  "version": 2,
  "deviceId": "dev-k3j9a1-lq2x8f",
  "deviceLabel": "Windows",              // 플랫폼 이름 (표시용)
  "updatedAt": 1764460800000,
  "books": {                              // 읽고 있는 파일 정보
    "sha256:9f2c…": {
      "syncKey": "sha256:9f2c…",
      "title": "별 헤는 밤", "author": "윤동주",
      "format": "txt", "fileSize": 48213,
      "fileName": "윤동주 시선 - 별 헤는 밤.txt",
      "contentSha256": "9f2c…",
      "sourceUrl": "https://nas.local/dav/books/별.txt", // http(s) 출처가 있을 때만
      "lastOpenedAt": 1764460700000
    }
  },
  "positions": {                          // 마지막 위치 + 목차(챕터) 제목
    "sha256:9f2c…": {
      "bookId": "sha256:9f2c…", "locator": "offset:10234",
      "percentage": 42.5, "chapterTitle": "제3장 별 헤는 밤",
      "updatedAt": 1764460700000, "deviceId": "dev-k3j9a1-lq2x8f"
    }
  },
  "bookmarks": { "sha256:9f2c…": [ { "id": "bm-…", "locator": "offset:9000", "...": "..." } ] },
  "bookmarkTombstones": { "sha256:9f2c…": { "offset:5000": 1764460000000 } }
}
```

- **포함 대상**: 읽기 위치, 책갈피, 삭제 기록 중 하나라도 있는 책만 넣는다(서재 전체 목록은 올리지 않음).
- **올리지 않는 것**: 기기의 저장 경로(`storedPath`), 표지 이미지, 뷰어 설정, WebDAV 비밀번호, 토큰.
- **크기 상한**: 네이티브/프록시의 요청 본문 상한(1 MiB) 안에 들도록 공백 없는 JSON으로 직렬화한다. 900 KiB를 넘으면 오래된 책부터 빼서 맞춘다.

### 2.4 병합 규칙

| 데이터 | 규칙 |
|---|---|
| 읽기 위치 | 책마다 `updatedAt`이 가장 큰 값이 이긴다(Last-Write-Wins). (`webdavSync.ts`의 `mergeDeviceDocuments`) |
| 책갈피 | `locator` 기준 합집합. 단, 같은 locator의 **삭제 기록(tombstone) 시각 이전에 만든** 책갈피는 제외 |
| 책갈피 삭제 기록 | locator별 최신 삭제 시각을 유지. 180일이 지난 기록은 정리 |
| 책 정보 | `lastOpenedAt`이 가장 최근인 기기의 정보 사용 |

- **삭제 기록이 필요한 이유**: 지금의 합집합 병합만으로는 A 기기에서 지운 책갈피가 B 기기 데이터에 남아 있다가 다음 동기화 때 되살아난다.
- **"열기만 해도 최신이 되는" 문제 방지**: 책을 열 때 위치가 이전과 같은(locator 동일) 경우에는 `updatedAt`을 갱신하지 않는다. 그래야 다른 기기에서 더 읽은 위치를 덮어쓰지 않는다.
- 기기 시계가 크게 틀리면 LWW 판정이 어긋날 수 있다. 개인 기기끼리는 대개 NTP로 맞춰져 있으므로 허용 범위로 본다.

## 3. 동기화 흐름

```
syncNow()
 ├─ 1. 설정에서 동기화용 WebDAV 서버 주소·아이디·폴더를 읽고, 자격 증명 저장소에서 비밀번호를 꺼냄
 ├─ 2. (필요 시) contentSha256 백필
 ├─ 3. PROPFIND Depth 0 → 폴더가 없으면 MKCOL로 /home, /home/easyviewer, /sync-v2, /devices 생성
 ├─ 4. PROPFIND Depth 1 /devices/ → *.json 목록 + etag/lastmodified
 ├─ 5. 다른 기기 파일 중 바뀐 것만 GET (16 MiB 상한) → 정제(sanitize) → 캐시 갱신
 ├─ 6. 로컬 상태(bookId 기준)를 syncKey 기준 문서로 변환
 ├─ 7. 로컬 문서 + 원격 문서들 병합
 ├─ 8. 병합 결과를 로컬 bookId로 되돌려 적용, 로컬에 없는 책은 "원격 전용"으로 보관
 ├─ 9. 병합된 내 문서를 PUT /devices/<deviceId>.json
 └─ 10. PROPFIND Depth 1 /books/ → 서버에 없는 내 서재의 책 파일(64 MiB 이하)과, 모든 기기에서
        삭제된 책의 서버 파일을 찾아 **전송 대기열에 넣기만 한다** (동기화 안에서 올리거나 지우지 않음)
```

### 3.1 자동 동기화 시점 (`settings.autoSync`, 기본 켜짐)

| 시점 | 동작 |
|---|---|
| 앱 시작(서재 화면 첫 진입) | 1회 동기화 |
| 읽기 위치 저장·책갈피 추가/삭제 | 30초 디바운스 후 동기화 (페이지를 넘길 때마다 요청하지 않음) |
| 앱이 백그라운드로 전환(`visibilitychange: hidden`) | 대기 중인 동기화를 즉시 실행 |
| 책 열기 | 백그라운드로 동기화하고, 다른 기기의 위치가 더 최신이면 **"다른 기기(Android)에서 58%까지 읽었습니다 — [이동]"** 배너 표시 (강제로 이동하지 않음) |

- 자동 동기화가 실패해도 화면을 막지 않는다. 상태 메시지로만 남기고, 수동 "지금 동기화"에서 오류와 승인 요청(사설망/자체 서명 인증서)을 보여 준다.
- 동기화가 이미 진행 중이면 겹쳐 실행하지 않고, 끝난 뒤 한 번 더 실행하도록 예약한다.

### 3.2 다른 기기에서 읽는 책 받아 오기

- 원격 전용 책은 동기화 화면에 제목, 진행률, 챕터, 마지막 기기를 보여 준다.
- 나중에 같은 파일을 가져오면(`addBookFromBuffer`) SHA-256이 일치하는 원격 위치·책갈피를 바로 적용한다.
- 그 책의 파일이 서버 `books/`에 있으면 목록에서 골라 **"선택한 책 받기"**로 전송 대기열에 넣는다. 받은 파일의 SHA-256이 `syncKey`와 다르면 버리고, 맞으면 서재에 추가해 다른 기기의 위치·책갈피부터 이어 읽는다.
- 서버에 파일이 아직 없으면 "그 기기에서 동기화하면 올라옵니다"라고 안내한다. 64 MiB보다 큰 책은 올리지 않으므로 같은 파일을 직접 추가해야 한다.
- 책 파일은 한 번만 올린다(서버 목록에 같은 이름이 있으면 건너뜀).

### 3.2.1 책 파일 전송 대기열 (`src/services/sync/transferQueue.ts`)

책 파일 올리기·받기·서버 삭제는 동기화와 분리된 하나의 대기열이 백그라운드에서 처리한다.

- **들어가는 때**: 서재에 책 추가(올리기), 동기화 화면 "선택한 책 받기"(받기), 동기화가 찾은 "서버에 없는 책"(올리기)과 "모든 기기에서 삭제된 책의 서버 파일"(삭제). 같은 작업(`종류:키`)은 두 번 들어가지 않는다.
- **처리**: 들어온 순서대로 **한 번에 하나**, 작업 사이 1.5초 쉼. 동기화가 진행 중이면 기다리고, 동기화는 진행 중인 전송이 끝난 뒤 시작한다 → 서버 연결은 항상 하나.
- **실패**: 작업은 맨 앞에 남기고 대기열 전체를 30초 → 1분 → … 최대 10분 멈춘 뒤 같은 작업부터 다시 시도(원인이 네트워크라면 다른 작업도 실패하므로). 수동 동기화가 성공하거나 "지금 다시 시도"를 누르면 바로 재개. 성공할 수 없는 작업(서버에 파일 없음, SHA-256 불일치, 서재에서 지운 책)은 건너뛰고 기록한다.
- **저장**: 대기열은 `sync_transfer_queue_v1`에 저장해 앱을 다시 시작해도 이어서 처리한다. 동기화 서버를 바꾸거나 해제하면 비운다.
- **표시**: 동기화 화면 "책 파일 전송" 영역에 처리 중인 작업, 대기 개수, 멈춘 이유·다시 시도 시각, 최근 결과를 보여 준다. 목록의 책에는 "받기 대기"/"받는 중"이 붙는다.

### 3.3 모든 기기에서 책 삭제

편수가 다른 같은 소설(예: 새 "소설 1-200.txt"를 받은 뒤 옛 "소설 1-190.txt")처럼 필요 없어진 책을 한 번에 지운다.

- **어디서**: 서재의 휴지통(동기화 서버가 등록돼 있으면 "다른 기기에서도 삭제할까요?"를 묻는다), 또는 동기화 화면 "다른 기기에서 읽는 중" 목록에서 책을 골라 **모든 기기에서 삭제**(두 번 눌러 확인).
- **기록**: 기기 문서에 `deletedBooks: { <syncKey>: 삭제 시각 }`을 싣는다. 기기마다 받은 기록을 합쳐(최신 시각 우선) 자기 문서에 다시 실어 전달하고, 180일이 지나면 버린다.
- **다른 기기**: 다음 동기화 때 그 책을 서재에서 지운다(읽기 위치·책갈피 포함, 파일은 그 기기의 "삭제 시 파일도 삭제" 설정을 따름). 단, 삭제 시각 **이후에 추가하거나 연 책**은 남긴다. 그런 책은 읽지 않았어도 기기 문서에 실어 다른 기기가 "다시 살아난 책"임을 알게 한다.
- **서버 파일**: 삭제 기록이 있고 그 뒤에 추가·열람한 기기가 없으면, 동기화하는 기기가 `books/<sha256>.<ext>`를 `DELETE`한다(이미 없으면 그대로 둠).
- **목록**: 삭제된 책은 "다른 기기에서 읽는 중" 목록에 나오지 않는다.
- v0.3.0 기기는 `deletedBooks`를 모르므로 그 기기에서는 지워지지 않는다(업데이트 후 동기화하면 지워짐).

## 4. 보안·네트워크

- 모든 요청은 기존 `remoteFetch`(Tauri: Rust `safe_remote_fetch`, 웹: `/__remote_proxy`)를 거친다. SSRF 차단, 사설망 승인, 자체 서명 인증서 고정(pinning) 정책을 그대로 적용한다.
- `forbidPlaintextPublic: true`: 인터넷의 WebDAV 서버에는 HTTPS로만 동기화한다(같은 LAN의 NAS는 승인 후 HTTP 허용).
- 네트워크 계층의 HTTP 메서드 허용 목록에 **`PUT`, `MKCOL`**을 추가한다(Rust `is_allowed_method`, `scripts/remoteProxyGuard.mjs`).
- **`DELETE`는 동기화 폴더의 책 파일에만** 허용한다: 주소가 `…/sync-v2/books/<소문자 64자리 hex>.<txt|epub>`이고 쿼리가 없을 때만 보내며, 리다이렉트는 따라가지 않는다(Rust `check_delete_target`, 프록시 `isAllowedDeleteTarget`). 그 밖의 `DELETE`와 `TRACE`·`CONNECT` 등은 계속 차단한다.
- 요청 본문 상한은 1 MiB를 유지하되, 책 파일을 올리는 **`PUT`만 64 MiB**까지 허용한다(Rust `max_request_body_bytes`, 프록시 `MAX_UPLOAD_BODY_BYTES`). 책 파일 PUT/GET은 시간 제한을 120초로 늘린다.
- 동기화용 WebDAV 서버는 책 다운로드용 WebDAV 연결과 **따로** 하나만 등록한다. 주소·아이디·폴더는 설정(`syncWebDavUrl`, `syncWebDavUsername`, `syncWebDavFolder`)에, 비밀번호는 자격 증명 저장소의 고정 id `sync-webdav`(앱은 OS 키체인, 웹은 동의 후 브라우저 저장소)에 둔다. 비밀번호는 설정에 들어가지 않는다.
- 자동 동기화를 하려면 **"비밀번호 기억"**이 켜져 있어야 하고, 꺼져 있거나 비밀번호가 없으면 동기화 화면에 안내를 띄운다. 서버나 폴더를 바꾸면 이전 동기화 캐시(기기 목록, 다른 기기 책 목록)를 지운다.
- 원격 파일 목록은 `^[A-Za-z0-9_-]{1,128}\.json$` 형식의 이름만 받는다. URL은 서버가 준 href가 아니라 직접 조합한다(경로 조작 차단).
- 원격 문서는 모두 `sanitize*` 함수로 형식, 길이, 개수 상한을 검사하고 `__proto__` 같은 키를 거른다.

## 5. 변경 파일

| 파일 | 내용 |
|---|---|
| `src/types/index.ts` | `SyncedBookInfo`, `DeviceSyncDocument`, `RemoteBookState` 타입. `ViewerSettings`에 `syncWebDavUrl`, `syncWebDavUsername`, `syncWebDavRememberPassword`, `syncWebDavFolder` 추가, `syncEndpoint` 삭제 |
| `src/services/network/webdavSyncTransport.ts` (신규) | URL 조합, 폴더 보장(PROPFIND/MKCOL), JSON 목록(PROPFIND), JSON GET/PUT |
| `src/services/network/webdavService.ts` | `encodeBasicAuth` export |
| `src/services/sync/webdavSync.ts` (신규) | syncKey 계산, 기기 문서 생성/정제/병합/적용 같은 순수 함수와 `synchronizeWithWebDav` 오케스트레이션 |
| `src/stores/useBookStore.ts` | `syncNow`를 WebDAV 전용으로 변경, 동기화 계정 저장(`saveSyncWebDavAccount`)·해제(`disconnectSyncWebDav`), 책갈피 삭제 기록, SHA-256 백필, 자동 동기화 디바운스/flush, 원격 전용 책 목록, 가져오기 시 원격 위치 적용 |
| `src/services/sync/syncAccount.ts` (신규) | 동기화용 WebDAV 계정: 주소·폴더 검사, 비밀번호 저장/읽기/삭제 (`sync-webdav`) |
| `src/stores/useSettingsStore.ts` | 새 설정 기본값. 예전 설정의 `syncWebDavConnectionId`는 읽을 때 버림 |
| `src/components/library/SyncModal.vue` | 동기화용 WebDAV 서버 등록·수정·연결 해제 폼(주소, 아이디, 비밀번호, 폴더, 비밀번호 기억), 자동 동기화 토글, 기기·원격 전용 책 목록. HTTP 엔드포인트·토큰 입력 삭제 |
| `src/views/LibraryView.vue`, `src/App.vue` | 시작 시 자동 동기화, 백그라운드 전환 시 flush. v0.1부터 숨겨져 있던 서재의 "동기화" 버튼 표시 |
| `src/views/ReaderView.vue` | 책을 열 때 "다른 기기 위치로 이동" 배너 |
| `src-tauri/src/lib.rs`, `scripts/remoteProxyGuard.mjs` | `PUT`, `MKCOL` 허용, `PUT` 요청 본문 상한 64 MiB |
| `src/services/sync/syncService.ts` | HTTP 동기화(`synchronizeReadingData`, 로컬 허브, Bearer 토큰) 삭제. 기기 ID·데이터 정제 함수만 남김. 예전 설정의 `syncEndpoint`/`syncProvider` 값은 읽을 때 버림 |
| `tests/unit/webdavSync.spec.ts` (신규) | 키 계산, 병합, 삭제 기록, 정제, 크기 제한, 원격 흐름(모의 WebDAV) 테스트 |

## 6. 단계

1. **1단계 (이번 구현)**: 2~4장 전체, 즉 WebDAV 동기화, 자동 동기화, 책 열기 배너, 원격 전용 책 목록, 테스트.
2. **2단계**: 원격 전용 책을 WebDAV에서 바로 받기. 기기 이름 직접 지정. 오래된 기기 파일 정리 UI.
3. **3단계 (선택)**: 뷰어 설정(글꼴·테마·목차 패턴) 동기화 옵션. 문서 종단간 암호화(사용자 암호문 기반 AES-GCM).

## 7. 검증

- `npm test`: 단위 테스트(병합, 삭제 기록, 정제, 모의 WebDAV 왕복)
- `npm run build`, `npm run check:boundaries`
- `cargo test` (src-tauri): 메서드 허용 목록
- 수동 확인: 서로 다른 두 기기(또는 웹 빌드 두 브라우저 프로필)에서 같은 WebDAV 폴더를 지정하고, 한쪽에서 읽은 뒤 다른 쪽에서 위치 배너와 책갈피가 반영되는지 확인
