# tickmarkr puts this folder on PYTHONPATH for every command and worker that runs in a worktree of a project.
#
# "pip install -e ." writes the folder it ran in into the environment. Python would import that checkout's code here as well,
# and a change in this worktree would never be tested. So the paths that lead into another checkout of the project lead into
# this one instead. Nothing else changes. Python runs this file by itself, after it has read the environment's own paths.
# It has to load in every Python, so it uses no new syntax.
import os
import sys


def _real(path):
    return os.path.realpath(path or os.curdir)


def _inside(path, folder):
    return path == folder or path.startswith(folder.rstrip(os.sep) + os.sep)


class _Checkouts(object):
    def __init__(self, here, others):
        self.here = _real(here)
        self.others = [folder for folder in map(_real, others) if folder != self.here]
        self.own = [_real(getattr(sys, name, sys.prefix)) for name in ("prefix", "exec_prefix")]
        self.used = []
        self.built = False

    def moved(self, path):
        """The same place in this checkout, or None for a path that does not lead into another one."""
        real = _real(path)
        if "site-packages" in real.split(os.sep) or any(_inside(real, folder) for folder in self.own if folder not in self.others):
            return None
        # One checkout can stand inside another, as this worktree does.
        owner = max([folder for folder in self.others + [self.here] if _inside(real, folder)] or [""], key=len)
        if not owner or owner == self.here:
            return None
        if owner not in self.used:
            self.used.append(owner)
        rest = os.path.relpath(real, owner)
        return self.here if rest == os.curdir else os.path.join(self.here, rest)

    def redirect(self):
        entries = []
        for entry in sys.path:
            if entry and isinstance(entry, str):
                entry = self.moved(entry) or entry
            if entry not in entries:
                entries.append(entry)
        sys.path[:] = entries
        # setuptools and the "editables" package name single packages in a finder of their own.
        for finder in list(sys.meta_path):
            module = sys.modules.get(getattr(finder, "__module__", None) or "")
            for table in (getattr(module, "MAPPING", None), getattr(module, "NAMESPACES", None), getattr(finder, "_redirections", None)):
                if not isinstance(table, dict):
                    continue
                for name, target in list(table.items()):
                    if isinstance(target, list):
                        target[:] = [self.moved(path) or path if isinstance(path, str) else path for path in target]
                    elif isinstance(target, str):
                        table[name] = self.moved(target) or target
        if self.used and not self.built:
            self.built = True
            sys.meta_path.append(_Built(self))


class _Built(object):
    """Finds what a build left in the other checkout: a compiled extension or a version file. Git ignores these, so no worktree has them.
    It comes last, and a file that Git knows is never taken from there."""

    def __init__(self, checkouts):
        self.checkouts = checkouts
        self.busy = False

    def find_spec(self, name, path=None, target=None):
        if self.busy:
            return None
        self.busy = True
        try:
            here = self.checkouts.here
            for folder in list(sys.path if path is None else path):
                if not folder or not isinstance(folder, str):
                    continue
                real = _real(folder)
                if not _inside(real, here):
                    continue
                for other in self.checkouts.used:
                    there = os.path.normpath(os.path.join(other, os.path.relpath(real, here)))
                    found = self._ignored(name, there, other)
                    if found:
                        return found
            return None
        finally:
            self.busy = False

    @staticmethod
    def _ignored(name, folder, checkout):
        if not os.path.isdir(folder):
            return None
        from importlib.machinery import PathFinder
        spec = PathFinder.find_spec(name, [folder])
        if spec is None or not spec.origin or not os.path.isfile(spec.origin):
            return None
        import subprocess
        env = dict((key, value) for key, value in os.environ.items() if not key.startswith("GIT_"))
        try:
            with open(os.devnull, "w") as nothing:
                code = subprocess.call(["git", "check-ignore", "-q", "--", spec.origin], cwd=checkout, env=env, stdout=nothing, stderr=nothing)
        except OSError:  # no Git here
            return None
        return spec if code == 0 else None


_checkouts = []


def _redirect():
    try:
        here = os.environ.get("TICKMARKR_PYTHON_CHECKOUT")
        others = [folder for folder in os.environ.get("TICKMARKR_PYTHON_OTHERS", "").split(os.pathsep) if folder]
        if here and others and not _checkouts:
            _checkouts.append(_Checkouts(here, others))
        for checkouts in _checkouts:
            checkouts.redirect()
    except Exception as error:
        sys.stderr.write("tickmarkr: could not point Python at this checkout, so tests may load the code of another one: %r\n" % (error,))


def _next():
    """The environment can have a sitecustomize of its own. This one stood before it."""
    mine = _real(os.path.dirname(os.path.abspath(__file__)))
    sys.path[:] = [entry for entry in sys.path if not entry or _real(entry) != mine]
    this = sys.modules.pop("sitecustomize", None)
    try:
        import sitecustomize  # noqa: F401
    except ImportError as error:
        if getattr(error, "name", "sitecustomize") != "sitecustomize":
            raise
    finally:
        if this is not None:
            sys.modules.setdefault("sitecustomize", this)


_redirect()
try:
    _next()
finally:
    _redirect()  # that file can add paths as well
