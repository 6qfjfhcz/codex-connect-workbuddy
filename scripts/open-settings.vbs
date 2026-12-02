Option Explicit
Dim sh, fso, repo, node
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
repo = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
node = "C:\Program Files\nodejs\node.exe"
sh.Run """" & node & """ """ & repo & "\src\settings.mjs""", 0, False
