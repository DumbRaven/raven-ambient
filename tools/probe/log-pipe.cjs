// 后台探针可能比收日志的终端活得更久。断管的 error 是异步事件，
// 包住 console.log 的 try/catch 接不到，Electron 会弹出主进程异常框。
function handleLogError(error) {
  if (error.code !== 'EPIPE') throw error;
}
process.stdout.on('error', handleLogError);
process.stderr.on('error', handleLogError);
