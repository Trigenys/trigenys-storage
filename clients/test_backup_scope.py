import importlib.util,os,tempfile,unittest
from pathlib import Path
from unittest.mock import patch
spec=importlib.util.spec_from_file_location("backup",Path(__file__).with_name("restic-backup.py"))
b=importlib.util.module_from_spec(spec);spec.loader.exec_module(b)
class ScopeTests(unittest.TestCase):
    def test_kernel_limits_required(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);m=root/"membership";m.write_text("0::/backup.scope\n");d=root/"backup.scope";d.mkdir()
            for name,value in (("memory.max","268435456"),("memory.swap.max","0"),("cpu.max","50000 100000"),("pids.max","64")):(d/name).write_text(value)
            self.assertTrue(b.scope_bounded(root,m))
            for name,value in (("memory.max","max"),("memory.max","536870912"),("memory.swap.max","1"),("cpu.max","max 100000"),("cpu.max","100000 100000"),("pids.max","65")):
                p=d/name;old=p.read_text();p.write_text(value)
                self.assertFalse(b.scope_bounded(root,m));p.write_text(old)
            m.write_text("0::/../backup.scope\n");self.assertFalse(b.scope_bounded(root,m))
    def test_no_recursion_or_unbounded_fallback(self):
        with patch.object(b,"scope_bounded",return_value=False),patch.dict(os.environ,{"TRIGENYS_BACKUP_SCOPE_ATTEMPTED":"1"}),patch.object(b.subprocess,"run") as run:
            with self.assertRaises(ValueError):b.enter_scope()
            run.assert_not_called()
if __name__=="__main__":unittest.main()
