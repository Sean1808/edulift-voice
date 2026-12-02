/**
 * 음성 추출기 → 구글 드라이브 업로드 (Google Apps Script)
 *
 * 설정 방법
 * 1) https://script.google.com 에서 [새 프로젝트] → 이 코드를 전부 붙여넣고 저장
 * 2) [배포] → [새 배포] → 유형 선택(톱니바퀴) → [웹 앱]
 *      - 실행 계정: 나
 *      - 액세스 권한이 있는 사용자: 모든 사용자
 * 3) [배포] → 권한 검토 → 내 계정 선택 → (확인되지 않은 앱 화면이면) 고급 → 이동 → 허용
 * 4) 나온 "웹 앱 URL"(…/exec)을 복사해서 음성 추출기 앱의 [구글 드라이브 연결]에 붙여넣기
 *
 * 파일은 이 스크립트를 배포한 계정의 드라이브에 저장됩니다.
 * 웹 앱 URL을 아는 사람은 이 드라이브에 파일을 올릴 수 있으니 다른 사람과 공유하지 마세요.
 */

const DEFAULT_FOLDER_NAME = '음성 추출기';

function doPost(e) {
  try {
    const req = JSON.parse(e.postData.contents);
    const folder = getFolder_(req.folderId);

    if (req.action === 'ping') {
      return json_({ ok: true, folder: folder.getName(), folderUrl: folder.getUrl() });
    }

    if (req.action === 'doc') {                     // 텍스트 → 구글 문서
      const doc = DocumentApp.create(String(req.name || '받아쓰기'));
      const body = doc.getBody();
      body.setText(String(req.text || ''));
      doc.saveAndClose();
      const file = DriveApp.getFileById(doc.getId());
      file.moveTo(folder);
      return json_({ ok: true, id: file.getId(), url: file.getUrl(), folder: folder.getName(), folderUrl: folder.getUrl() });
    }

    if (req.action === 'upload') {                  // 음성·자막·텍스트 파일
      const bytes = Utilities.base64Decode(req.data);
      const blob = Utilities.newBlob(bytes, req.mimeType || 'application/octet-stream', req.name || 'file');
      const file = folder.createFile(blob);
      return json_({ ok: true, id: file.getId(), url: file.getUrl(), folder: folder.getName(), folderUrl: folder.getUrl() });
    }

    return json_({ ok: false, error: '알 수 없는 요청' });
  } catch (err) {
    return json_({ ok: false, error: String(err && err.message || err) });
  }
}

function doGet() {
  return json_({ ok: true, app: '음성 추출기 드라이브 연결', message: '연결 주소가 맞습니다. 이 주소를 앱에 붙여넣으세요.' });
}

function getFolder_(id) {
  if (id) return DriveApp.getFolderById(id);
  const it = DriveApp.getFoldersByName(DEFAULT_FOLDER_NAME);
  return it.hasNext() ? it.next() : DriveApp.createFolder(DEFAULT_FOLDER_NAME);
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
