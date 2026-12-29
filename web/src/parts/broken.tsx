import { Component, type ReactNode } from 'react';
import { Button, Card } from '../ui';

const Words = ({ again }: { readonly again?: () => void }) => (
  <Card title="Something went wrong on this page">
    <div className="as-form" role="alert"><p>Copying goes on, and nothing you saved is lost.</p><div className="as-row">{again ? <Button variant="brand" onClick={again}>Try again</Button> : null}<a href="/">Go to the first page</a></div></div>
  </Card>
);

interface Props { /** Changes when another page opens: then it starts again. */ readonly at: string; readonly children: ReactNode; /** What stands in the place of a broken row. Without it: the whole message. */ readonly small?: string }
/** Keeps a fault in one place from emptying the whole window. */
export class Guard extends Component<Props, { readonly broken: boolean }> {
  override state = { broken: false };
  static getDerivedStateFromError(): { broken: boolean } { return { broken: true }; }
  override componentDidUpdate(before: Props): void { if (this.state.broken && before.at !== this.props.at) this.setState({ broken: false }); }
  override render(): ReactNode {
    if (!this.state.broken) return this.props.children;
    return this.props.small ? <p className="as-weak">{this.props.small}</p> : <Words again={() => this.setState({ broken: false })} />;
  }
}
/** Instead of everything, when even the frame can't be drawn. */
export const BrokenProgram = ({ children }: { readonly children: ReactNode }) => <Guard at="program">{children}</Guard>;
