// 占位页（B0 建路由壳用）：这几屏在后面的批次里按流程图重做，先保证点上不报错。
import { Hammer } from 'lucide-react';
import { EmptyState } from '../components/kit.jsx';

export default function Holding({ title = '这一屏', desc = '这一屏正在按新界面重做，旁边这几屏可以先看。' }) {
  return (
    <div className="page">
      <div className="card">
        <EmptyState icon={<Hammer />} title={title} desc={desc} />
      </div>
    </div>
  );
}
