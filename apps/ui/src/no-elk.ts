// Stands in for elkjs, Mermaid's second layout engine: 1.5 MB, under a licence this package does not carry. Diagrams use the first one.
export default class {
  layout(): Promise<never> {
    return Promise.reject(new Error('This layout is not included.'));
  }
}
