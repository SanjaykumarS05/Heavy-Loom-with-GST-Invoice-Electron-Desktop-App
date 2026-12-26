!macro customInstall
  Delete "$APPDATA\${APP_PACKAGE_NAME}\install-state.json"
  CreateDirectory "$APPDATA\${APP_PACKAGE_NAME}"
  FileOpen $0 "$APPDATA\${APP_PACKAGE_NAME}\.reinstall-pending" w
  FileWrite $0 "reinstall"
  FileClose $0
!macroend

!macro customUnInstall
  Delete "$APPDATA\${APP_PACKAGE_NAME}\install-state.json"
!macroend
