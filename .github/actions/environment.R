# Ours, not r-universe's. What this job builds and checks with: environment.tsv, one row per installed
# package that R finds first, R itself among them as `R` with its Subversion revision in `sha`. Also
# printed, since a job whose package does not build uploads no files. getdeps.R calls it when the
# dependencies are installed and before the package's own code runs. Base R only: anything installed
# for this would be there for the package too, and hide a dependency it does not declare.
write_environment <- function(file = 'environment.tsv'){
  pkgs <- as.data.frame(installed.packages(fields = c('Repository', 'RemoteSha'), noCache = TRUE), stringsAsFactors = FALSE)
  pkgs <- pkgs[!duplicated(pkgs$Package), ]
  pkgs <- pkgs[order(tolower(pkgs$Package), pkgs$Package), ]
  out <- data.frame(package = c('R', pkgs$Package), version = c(format(getRversion()), pkgs$Version),
    built = c(R.version$platform, pkgs$Built), repository = c(R.version.string, pkgs$Repository),
    sha = c(R.version[['svn rev']], pkgs$RemoteSha), stringsAsFactors = FALSE)
  out[] <- lapply(out, function(x) gsub('[[:space:]]+', ' ', x))
  con <- file(file, 'wb') # so that lines end the same on Windows
  write.table(out, con, sep = '\t', quote = FALSE, row.names = FALSE, na = '')
  close(con)
  cat('::group::Installed packages (environment.tsv)\n')
  writeLines(readLines(file))
  cat('::endgroup::\n')
}
