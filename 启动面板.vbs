Option Explicit
' 节点哨兵 —— 双击启动（服务 + 应用窗口）
Dim sh, fso, base, item, nodePath, edge, dir, ok, http, i, logPath, portBusy

Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

' 用脚本自身目录，整个文件夹挪走也能用
dir = fso.GetParentFolderName(WScript.ScriptFullName)
logPath = dir & "\start.log"

' ---------- 找 node.exe ----------
nodePath = ""
base = sh.ExpandEnvironmentStrings("%USERPROFILE%") & "\.workbuddy\binaries\node\versions"
If fso.FolderExists(base) Then
  For Each item In fso.GetFolder(base).SubFolders
    If fso.FileExists(item.Path & "\node.exe") Then nodePath = item.Path & "\node.exe"
  Next
End If

If nodePath = "" Then
  MsgBox "找不到 node.exe。" & vbCrLf & vbCrLf & "请确认 WorkBuddy 已安装。", 16, "节点哨兵"
  WScript.Quit 1
End If

' ---------- 服务是否可用 ----------
Function ServiceUp()
  Dim h
  ServiceUp = False
  On Error Resume Next
  Set h = CreateObject("MSXML2.ServerXMLHTTP.6.0")
  h.setTimeouts 800, 800, 1200, 1200
  h.open "GET", "http://127.0.0.1:7788/api/meta", False
  h.send
  If Err.Number = 0 Then
    If h.Status = 200 Then ServiceUp = True
  End If
  Err.Clear
  On Error GoTo 0
End Function

ok = ServiceUp()

If Not ok Then
  ' 端口被占但服务不健康 = 上次残留的僵尸进程，清掉
  portBusy = False
  On Error Resume Next
  Dim ex
  Set ex = sh.Exec("cmd /c netstat -ano -p tcp | findstr LISTENING | findstr :7788")
  If Err.Number = 0 Then
    Do While Not ex.StdOut.AtEndOfStream
      If Trim(ex.StdOut.ReadLine) <> "" Then portBusy = True
    Loop
  End If
  Err.Clear
  On Error GoTo 0

  If portBusy Then
    sh.Run "cmd /c for /f ""tokens=5"" %a in ('netstat -ano -p tcp ^| findstr LISTENING ^| findstr :7788') do taskkill /F /PID %a", 0, True
    WScript.Sleep 1500
  End If

  sh.CurrentDirectory = dir
  sh.Run """" & nodePath & """ """ & dir & "\server.js""", 0, False

  ' 等到真的能访问才开窗口，最多 25 秒
  For i = 1 To 50
    WScript.Sleep 500
    If ServiceUp() Then
      ok = True
      Exit For
    End If
  Next

  If Not ok Then
    MsgBox "服务没能启动（等了 25 秒）。" & vbCrLf & vbCrLf & _
           "常见原因：" & vbCrLf & _
           "1. 端口 7788 被别的软件占用" & vbCrLf & _
           "2. 依赖没装：在项目目录执行 npm install" & vbCrLf & vbCrLf & _
           "看日志：" & logPath, 16, "节点哨兵 · 启动失败"
    WScript.Quit 1
  End If
End If

' ---------- 打开应用窗口 ----------
edge = "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
If Not fso.FileExists(edge) Then edge = "C:\Program Files\Microsoft\Edge\Application\msedge.exe"
If fso.FileExists(edge) Then
  sh.Run """" & edge & """ --app=http://127.0.0.1:7788 --window-size=1080,780", 1, False
Else
  sh.Run "http://127.0.0.1:7788", 1, False
End If
