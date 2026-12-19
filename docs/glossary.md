# 术语表

## AgentSession

Pi SDK 创建和管理的会话对象。它拥有一个对话的模型、工具、消息队列、压缩状态和扩展运行时。

## Bot

一个消息平台机器人实例。Bot 保存平台凭据、默认 PersonaPreset、模型、工作区和访问策略。

## Channel Adapter

消息渠道适配器。负责把特定平台的协议转换为 `pi-botx` 的统一消息模型，并把统一出站消息转换为平台原生格式。

## DeliveryTarget

主动投递目标。包含 Bot、聊天、话题和线程等稳定路由信息。

## DeliveryReceipt

出站投递回执。记录平台消息 ID、投递状态，以及结果是否明确。

## Gateway

`pi-botx` 的后台网关进程。负责渠道连接、鉴权、去重、队列、会话路由、交互和投递。

## InboundMessage

完成平台无关转换的入站消息。包含事件标识、Bot、聊天、发送者、正文、附件和触发信息。

## InteractionRequest

需要用户回答的请求。例如确认、选择或文本输入，由 Pi 扩展产生并通过消息平台呈现。

## OutboundMessage

完成平台无关转换的出站消息。由内容块和交互块组成。

## PersonaPreset

机器人人格定义。主要包含人格名称、说明和系统提示内容，可选关联技能与工具。CLI 使用 `persona`，飞书命令使用 `/preset` 和 `/persona`。

## Control Request

CLI 发送到 Unix Socket 控制服务的 HTTP/JSON 请求。请求与响应使用 TypeBox Schema 校验，资源路径使用 `/v1` 前缀。

## Session Binding

聊天与 Pi Session 的持久映射。记录某个 Bot 的某个聊天或话题当前使用哪个 Pi Session。

## Turn

一次用户输入触发的完整执行过程。其中可能包含多次模型请求、工具调用、重试和自动压缩。
