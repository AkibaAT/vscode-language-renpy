This directory contains scripts used to help maintain the project.


update_from_renpy.sh
--------------------

Run this to copy files from Ren'Py into this project. Right now, both files are built
as part of the documentation build process, so you need to run that before running this
script. The files copied are:

``keywords.py``
    This contains regular expressions for keywords and properties.
``renpy.json``
    This contains information about the Ren'Py API.


generate.py
-----------

Generates ``syntaxes/renpy.*.tmLanguage.json`` and ``syntaxes/renpy.tmLanguage.json``
from the ``.tmLanguage.yaml`` sources using regexes from ``keywords.py``. Run
automatically before webpack builds unless ``SKIP_GRAMMAR_GENERATE=1`` is set.
