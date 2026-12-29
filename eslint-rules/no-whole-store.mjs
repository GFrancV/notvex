// A component that reads a whole store redraws on every change to it, used or not.
const STORE_HOOK = /^use\w*Store$/

const isIdentity = (fn) =>
  fn?.type === 'ArrowFunctionExpression' &&
  fn.body.name !== undefined &&
  fn.body.name === fn.params[0]?.name

export default {
  meta: {
    type: 'suggestion',
    docs: { description: 'Forbid reading a whole store; select only what is used' },
    schema: [],
    messages: { wholeStore: 'Select only what you use, not the whole store.' }
  },
  create(context) {
    return {
      CallExpression(node) {
        if (!STORE_HOOK.test(node.callee.name)) return
        const [arg] = node.arguments
        const selector = arg?.callee?.name === 'useShallow' ? arg.arguments[0] : arg
        if (!selector || isIdentity(selector)) context.report({ node, messageId: 'wholeStore' })
      }
    }
  }
}
