// Command dsm-extract builds a file-level and package-level design structure
// matrix (DSM) of a Go module and prints its measures as JSON.
//
// Usage: run it at a release tag of its repository, with the module root of
// the code to measure as -dir:
//
//	go run github.com/KOCEAN33/code-checks/dsm-extract@<tag> -dir <module root> [-edges] [package patterns]
//
// The package patterns are relative to -dir and default to ./... . Output is
// one indented JSON object on stdout, identical across runs on the same tree:
// file.elements is the count of non-test files, core and core_size are the
// Core's files and count, core_share is core_size over file.elements, and
// file.propagation_cost and package.propagation_cost are the densities of the
// visibility matrices. classes names each file Core, Shared, Periphery, or
// Control, and -edges adds the file-level dependency pairs.
//
// A file depends on another file of the module when an identifier in it uses
// an object declared in that file: a type, function, variable, constant,
// method, or field. A package depends on another package of the module when
// it imports it. Test files are excluded, and so is a non-main package that
// no other loaded package imports, such as a helper only tests import, since
// no built program contains it.
//
// Measures follow Baldwin, MacCormack, and Rusnak, "Hidden Structure" (HBS
// 13-093): the visibility matrix is the transitive closure with ones on the
// diagonal, propagation cost is its density, and the Core is the largest
// cyclic group (strongly connected component).
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"golang.org/x/tools/go/packages"
)

type group struct {
	Size  int      `json:"size"`
	Files []string `json:"files"`
}

type level struct {
	Elements        int     `json:"elements"`
	DirectDeps      int     `json:"direct_deps"`
	PropagationCost float64 `json:"propagation_cost"`
	CyclicGroups    []group `json:"cyclic_groups"`
}

type result struct {
	Module    string            `json:"module"`
	Package   level             `json:"package"`
	File      level             `json:"file"`
	Core      []string          `json:"core"`
	CoreSize  int               `json:"core_size"`
	CoreShare float64           `json:"core_share"`
	Classes   map[string]string `json:"classes,omitempty"`
	Edges     [][2]string       `json:"edges,omitempty"`
}

func main() {
	dir := flag.String("dir", ".", "module root")
	withEdges := flag.Bool("edges", false, "print file edges")
	flag.Parse()
	patterns := flag.Args()
	if len(patterns) == 0 {
		patterns = []string{"./..."}
	}
	root, err := filepath.Abs(*dir)
	if err != nil {
		fail(err)
	}
	cfg := &packages.Config{
		Mode: packages.NeedName | packages.NeedFiles | packages.NeedImports |
			packages.NeedTypes | packages.NeedTypesInfo | packages.NeedSyntax | packages.NeedModule,
		Dir:   root,
		Tests: false,
	}
	pkgs, err := packages.Load(cfg, patterns...)
	if err != nil {
		fail(err)
	}
	if packages.PrintErrors(pkgs) > 0 {
		fail(fmt.Errorf("package load errors"))
	}
	imported := map[string]bool{}
	for _, p := range pkgs {
		for imp := range p.Imports {
			imported[imp] = true
		}
	}
	var kept []*packages.Package
	for _, p := range pkgs {
		if p.Name == "main" || imported[p.PkgPath] {
			kept = append(kept, p)
		}
	}
	pkgs = kept
	modPath := ""
	pkgIdx := map[string]int{}
	var pkgNames []string
	fileIdx := map[string]int{}
	var fileNames []string
	for _, p := range pkgs {
		if p.Module != nil && modPath == "" {
			modPath = p.Module.Path
		}
		pkgIdx[p.PkgPath] = len(pkgNames)
		pkgNames = append(pkgNames, p.PkgPath)
		for _, f := range p.GoFiles {
			if !strings.HasSuffix(f, ".go") {
				continue
			}
			rel, _ := filepath.Rel(root, f)
			fileIdx[f] = len(fileNames)
			fileNames = append(fileNames, rel)
		}
	}
	nf, np := len(fileNames), len(pkgNames)
	fdsm := newMatrix(nf)
	pdsm := newMatrix(np)
	for _, p := range pkgs {
		for imp := range p.Imports {
			if j, ok := pkgIdx[imp]; ok {
				pdsm[pkgIdx[p.PkgPath]][j] = true
			}
		}
		for _, syn := range p.Syntax {
			from, ok := fileIdx[p.Fset.File(syn.Pos()).Name()]
			if !ok {
				continue
			}
			for id, obj := range p.TypesInfo.Uses {
				if obj == nil || !obj.Pos().IsValid() || obj.Pkg() == nil {
					continue
				}
				if p.Fset.File(id.Pos()) != p.Fset.File(syn.Pos()) {
					continue
				}
				if _, ok := pkgIdx[obj.Pkg().Path()]; !ok {
					continue
				}
				to, ok := fileIdx[p.Fset.Position(obj.Pos()).Filename]
				if ok && to != from {
					fdsm[from][to] = true
				}
			}
		}
	}
	res := result{Module: modPath}
	res.Package = measure(pdsm, pkgNames)
	res.File = measure(fdsm, fileNames)
	if len(res.File.CyclicGroups) > 0 {
		res.Core = res.File.CyclicGroups[0].Files
		res.CoreSize = len(res.Core)
		res.CoreShare = float64(res.CoreSize) / float64(nf)
		res.Classes = classify(fdsm, fileNames, res.Core)
	}
	if *withEdges {
		for i := range fdsm {
			for j := range fdsm[i] {
				if fdsm[i][j] {
					res.Edges = append(res.Edges, [2]string{fileNames[i], fileNames[j]})
				}
			}
		}
	}
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	if err := enc.Encode(res); err != nil {
		fail(err)
	}
}

func newMatrix(n int) [][]bool {
	m := make([][]bool, n)
	for i := range m {
		m[i] = make([]bool, n)
	}
	return m
}

// closure returns the visibility matrix: Warshall's transitive closure with
// ones on the diagonal.
func closure(d [][]bool) [][]bool {
	n := len(d)
	v := newMatrix(n)
	for i := range d {
		copy(v[i], d[i])
		v[i][i] = true
	}
	for k := 0; k < n; k++ {
		for i := 0; i < n; i++ {
			if !v[i][k] {
				continue
			}
			for j := 0; j < n; j++ {
				if v[k][j] {
					v[i][j] = true
				}
			}
		}
	}
	return v
}

func measure(d [][]bool, names []string) level {
	n := len(d)
	l := level{Elements: n, CyclicGroups: []group{}}
	for i := range d {
		for j := range d[i] {
			if d[i][j] {
				l.DirectDeps++
			}
		}
	}
	v := closure(d)
	ones := 0
	for i := range v {
		for j := range v[i] {
			if v[i][j] {
				ones++
			}
		}
	}
	if n > 0 {
		l.PropagationCost = float64(ones) / float64(n*n)
	}
	// Two elements share a cyclic group when each sees the other.
	seen := make([]bool, n)
	for i := 0; i < n; i++ {
		if seen[i] {
			continue
		}
		var members []string
		for j := 0; j < n; j++ {
			if v[i][j] && v[j][i] {
				seen[j] = true
				members = append(members, names[j])
			}
		}
		if len(members) > 1 {
			sort.Strings(members)
			l.CyclicGroups = append(l.CyclicGroups, group{Size: len(members), Files: members})
		}
	}
	// Equal sizes break on the first file name, so the Core does not depend on
	// the order packages.Load returns packages in.
	sort.Slice(l.CyclicGroups, func(a, b int) bool {
		ga, gb := l.CyclicGroups[a], l.CyclicGroups[b]
		if ga.Size != gb.Size {
			return ga.Size > gb.Size
		}
		return ga.Files[0] < gb.Files[0]
	})
	return l
}

// classify assigns each file outside the Core to Shared, Periphery, or
// Control by its visibility fan-in (VFI) and fan-out (VFO) against the Core's.
func classify(d [][]bool, names []string, core []string) map[string]string {
	v := closure(d)
	n := len(d)
	vfi := make([]int, n)
	vfo := make([]int, n)
	for i := 0; i < n; i++ {
		for j := 0; j < n; j++ {
			if v[i][j] {
				vfo[i]++
				vfi[j]++
			}
		}
	}
	inCore := map[string]bool{}
	for _, f := range core {
		inCore[f] = true
	}
	ci := -1
	for i, f := range names {
		if inCore[f] {
			ci = i
			break
		}
	}
	out := map[string]string{}
	for i, f := range names {
		switch {
		case inCore[f]:
			out[f] = "Core"
		case vfi[i] >= vfi[ci] && vfo[i] < vfo[ci]:
			out[f] = "Shared"
		case vfi[i] < vfi[ci] && vfo[i] < vfo[ci]:
			out[f] = "Periphery"
		case vfi[i] < vfi[ci] && vfo[i] >= vfo[ci]:
			out[f] = "Control"
		default:
			out[f] = "Unclassified"
		}
	}
	return out
}

func fail(err error) {
	fmt.Fprintln(os.Stderr, "dsm-extract:", err)
	os.Exit(1)
}
