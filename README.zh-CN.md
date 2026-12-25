[English](README.md) | 简体中文

# Mira 插件

[Mira](https://github.com/imhuso/mira) 的可选插件。每个目录是一个插件。

| 插件 | 用途 |
|---|---|
| [`models-magpie`](models-magpie/README.md) | 使用本机 Magpie 网关提供的模型 |
| [`models-ccswitch`](models-ccswitch/README.md) | 导入 CC Switch 中配置的模型服务 |
| [`memory-hindsight`](memory-hindsight/README.md) | 把长期记忆存到 Hindsight 服务 |
| [`telegram`](telegram/README.md) | 接入 Telegram Bot，接收通知并远程控制 |
| [`weixin`](weixin/README.md) | 扫码登录接入个人微信聊天，远程控制 |
| [`secretary`](secretary/README.md) | 启用 Mira Core 内置的可选跨项目秘书角色 |

## 安装、更新、卸载

插件在启用之前不会运行。安装时加 `--enable` 可直接启用，否则执行 `mira plugin enable <id>`。

```sh
mira plugin add imhuso/mira-plugins/models-magpie --enable
mira plugin update models-magpie   # 不带 ID 时更新所有已安装插件
mira plugin remove models-magpie   # 保留插件设置和已存的密钥
```

插件以你的用户权限运行，只安装你信任的插件。

## 更多

- [参与贡献](CONTRIBUTING.md)
- [安全问题](SECURITY.md)
- [MIT 许可证](LICENSE)。打包进各插件的第三方包，其许可证见该插件的 `dist/THIRD_PARTY_NOTICES.txt`。
