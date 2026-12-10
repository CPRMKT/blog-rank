# 서버 밖 백업 A안(2026-12-04 승인): PC 가 서버에서 플레이스 일일 백업을 끌어온다(pull).
# - 서버에는 PC 쪽 자격증명·DB 비밀번호를 두지 않는다. PC 의 ~/.ssh/config 'blogrank' 접속만 쓴다.
# - 아무것도 지우지 않는다(서버·PC 모두). 52주 넘은 주간 사본은 목록만 알려 준다.
# - 받은 뒤 verify_backup.mjs 로 해시·줄 수를 확인하고, 통과해야 폴더 이름(받은 날짜 yyyy-MM-dd)을 확정한다.
# - 2026-12-04 승인: 주 1회(월요일 16:30, PC 가 꺼져 있었으면 켜진 뒤) 작업 스케줄러로 돈다. 처음 사본 2026-12 폴더는 그대로 둔다.
#
# 사용: powershell -NoProfile -ExecutionPolicy Bypass -File pull_backup.ps1 [-Root C:\Users\qlwnr\Backups\blog-rank-db]
param(
  [string]$Root = 'C:\Users\qlwnr\Backups\blog-rank-db',
  [string]$Remote = 'blogrank:/var/backups/blog-rank/daily'
)
$ErrorActionPreference = 'Stop'
# 2026-12-11 승인: node 가 쓰는 UTF-8 출력을 PowerShell 5.1 이 CP949 로 읽어 pull.log 한글이 깨지던 것 수정
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$month = Get-Date -Format 'yyyy-MM-dd'
$dest = Join-Path $Root $month
$part = "$dest.partial"
$logFile = Join-Path $Root 'pull.log'
New-Item -ItemType Directory -Force $Root | Out-Null
function Write-Log($m) { $line = "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] $m"; Write-Output $line; Add-Content -Path $logFile -Value $line -Encoding utf8 }

if (Test-Path $dest) { Write-Log "오늘 사본이 이미 있음: $dest — 건너뜀"; exit 0 }
if (Test-Path $part) { Write-Log "지난 시도의 미완성 폴더가 남아 있음: $part — 확인 후 직접 정리하세요(자동 삭제 안 함)"; exit 1 }

Write-Log "받기 시작: $Remote → $part"
& scp -q -p -r -o BatchMode=yes -o ConnectTimeout=20 $Remote $part
if ($LASTEXITCODE -ne 0) { Write-Log "scp 실패(코드 $LASTEXITCODE)"; exit 1 }

# node 의 오류 출력(stderr)도 로그에 남긴다. 'Stop' 이면 PowerShell 5.1 이 stderr 첫 줄에서 스크립트를 끊어
# 로그에 아무것도 안 남으므로 이 구간만 'Continue'. 성공 여부는 종료 코드로만 판단한다(실패면 여전히 실패로 끝).
$ErrorActionPreference = 'Continue'
& node (Join-Path $here 'verify_backup.mjs') $part 2>&1 | ForEach-Object {
  $t = if ($_ -is [System.Management.Automation.ErrorRecord]) { "(오류 출력) " + $_.Exception.Message } else { [string]$_ }
  if ($t.Trim() -and $t -ne '(오류 출력) ') { Write-Log $t }
}
$verifyExit = $LASTEXITCODE
$ErrorActionPreference = 'Stop'
if ($verifyExit -ne 0) { Write-Log "확인 실패(종료 코드 $verifyExit) — $part 를 그대로 두었습니다"; exit 1 }
Rename-Item -Path $part -NewName $month
Write-Log "완료: $dest"

# 10/26~11/10 기준 백업은 영구 보관 — 아직 따로 떼어 두지 않았으면 이번 사본에서 복사해 둔다(서버는 90일 뒤 지움)
$base = Join-Path $Root 'baseline-2026-10-26_11-10'
if (-not (Test-Path $base)) {
  $files = Get-ChildItem $dest | Where-Object { $_.Name -match '^place_rankings_(2026-10-(2[6-9]|3[01])|2026-11-(0[1-9]|10))\.' }
  if ($files.Count -eq 32) { New-Item -ItemType Directory $base | Out-Null; $files | Copy-Item -Destination $base; Write-Log "기준 백업 16일(32파일) 영구 폴더로 복사: $base" }
  else { Write-Log "기준 백업 파일이 32개가 아님($($files.Count)) — 영구 폴더 만들지 않음" }
}

# 52주 넘은 사본은 알리기만 한다(지우지 않음)
$old = Get-ChildItem $Root -Directory | Where-Object { $_.Name -match '^\d{4}-\d{2}(-\d{2})?$' } | Sort-Object Name -Descending | Select-Object -Skip 52
if ($old) { Write-Log "52주 넘은 사본(직접 정리 대상): $($old.Name -join ', ')" }
