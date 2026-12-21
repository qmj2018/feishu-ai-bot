// Classification can restrict a single Codex turn, never grant permissions.
// Ambiguous follow-ups ("继续", "按方案做") retain the session's normal mode.
const changes = /修复|修一下|改一改|改掉|帮我改|改吧|写个|写一个|写成|产出文档|重写|落库|补充测试|应用补丁|改造|发起|合到|打包|构建|优化吧|改动|修改|改下|改一下|改成|重构|优化一下|新增|添加|创建|编写|写入|写到|生成文件|落盘|保存|落地|实现一下|执行|更新|提交|推送|合入|合并|批准|通过评审|发布|部署|上线|重启|安装|升级|删除|清理|回滚|跑一下|运行|测试一下|截图|录屏|通知|发给|发送|同步|拉取|\b(?:fix|edit|modify|implement|create|write|save|run|test|commit|push|merge|approve|deploy|restart|install|delete|update)\b/i;
const question = /^(?:你好|您好|早上好|谢谢|hi|hello)[！!。,.，\s]*$|^(?:什么是|为什么|怎么|如何|哪些|有没有|能否解释|是否支持|请问)|(?:吗|么|呢|什么|为什么|怎么回事|多少|哪些|哪儿|哪里|咋回事|[?？])[?？。!！]*$/i;
const analysis = /^(?:调研|回查|研究|分析|排查|解释|解读|讲解|介绍|总结|归纳|梳理|回顾|查看|查询|核查|了解|对比|比较|评估|翻译|审查|审阅|评审|检查|设计|给出建议|给出方案|看看|看下|看一下|查下|查一下)|代码审查|代码评审|技术调研|设计.{0,16}(?:架构|方案)|技术方案设计|架构设计|\b(?:review|explain|research|summarize|compare|investigate)\b|^\/tech-design(?:\s|$)/i;

export function readOnlyIntent(input: string) {
  const text = input.trim().replace(/^(?:麻烦你|麻烦|请你|请|帮我|帮忙|给我|能否|先){1,5}/, '');
  if (!text || changes.test(text.replace(/^(review|审查|评审|审阅)(?:一下)?\s*(?:最新|这个|这次|本次|最近的?)?\s*(?:提交|改动|commit)/i, '$1')) || /(?:然后|并且|并|再|顺便|同时).*(?:改|做|写|加|补|修|跑|发|建|实现|优化)/.test(text)) return false;
  return question.test(text) || analysis.test(text);
}
